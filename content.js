(function initializeUhcClaimPdfRunner() {
  const CONTENT_SCRIPT_VERSION = '1.0.15';

  if (window.uhcClaimPdfRunner && window.uhcClaimPdfRunner.version === CONTENT_SCRIPT_VERSION) {
    return;
  }

  // If Chrome injects a newer copy after the extension is reloaded, ask the old copy to stop.
  if (window.uhcClaimPdfRunner) {
    window.uhcClaimPdfRunner.stopRequested = true;
  }

  const runner = {
    version: CONTENT_SCRIPT_VERSION,
    running: false,
    stopRequested: false,
    status: createEmptyStatus()
  };

  window.uhcClaimPdfRunner = runner;

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || !message.type) {
      return false;
    }

    if (message.type === 'UHC_GET_STATUS') {
      sendResponse({
        ok: true,
        status: runner.status
      });

      return true;
    }

    if (message.type === 'UHC_STOP') {
      runner.stopRequested = true;
      runner.status.message = 'Stop requested. The current claim will finish before stopping.';

      sendResponse({
        ok: true,
        status: runner.status
      });

      return true;
    }

    if (message.type === 'UHC_START') {
      startRun(message.options || {});

      sendResponse({
        ok: true,
        status: runner.status
      });

      return true;
    }

    return false;
  });

  async function startRun(options) {
    if (runner.running) {
      runner.status.message = 'Already running.';
      return;
    }

    runner.running = true;
    runner.stopRequested = false;
    runner.status = createEmptyStatus();
    runner.status.running = true;
    runner.status.startedAt = new Date().toISOString();
    runner.status.message = 'Reading UHC results table...';

    try {
      await waitForResultsPage('initial read');
      await setSafePageSizeIfAvailable();
      await waitForResultsPage('after page size setup');

      const targetClaimNumbers = normalizeTargetClaims(options.targetClaimNumbers);
      const useCsvTargets = targetClaimNumbers.length > 0;
      const maxPages = readPositiveInteger(options.maxPages, 100);
      const delayAfterClaimOpenMs = readNonNegativeInteger(options.delayAfterClaimOpenMs, 10000);
      const delayAfterPdfMs = readPositiveInteger(options.delayAfterPdfMs, 10000);
      const delayAfterResultsReturnMs = readNonNegativeInteger(options.delayAfterResultsReturnMs, 10000);

      runner.status.totalResults = readTotalResultsCount();
      runner.status.targetClaimCount = targetClaimNumbers.length;
      runner.status.message = 'Processing visible results.';

      let pagesVisited = 0;
      let reachedLastPage = false;

      while (!runner.stopRequested && !reachedLastPage) {
        pagesVisited += 1;
        runner.status.currentPage = readCurrentPageText();
        runner.status.pagesVisited = pagesVisited;

        if (pagesVisited > maxPages) {
          runner.status.message = `Stopped after max page limit of ${maxPages}.`;
          break;
        }

        await processCurrentPage({
          targetClaimNumbers,
          useCsvTargets,
          delayAfterClaimOpenMs,
          delayAfterPdfMs,
          delayAfterResultsReturnMs
        });

        if (runner.stopRequested) {
          runner.status.message = 'Stopped by user.';
          break;
        }

        reachedLastPage = shouldStopAfterCurrentPage(useCsvTargets, targetClaimNumbers);

        if (!reachedLastPage) {
          const movedToNextPage = await goToNextPage();

          if (!movedToNextPage) {
            reachedLastPage = true;
          }
        }
      }

      if (!runner.stopRequested) {
        runner.status.message = 'Finished.';
      }
    } catch (error) {
      runner.status.message = error.message;
      runner.status.errors.push({
        claimNumber: runner.status.currentClaimNumber || '',
        message: error.message,
        at: new Date().toISOString()
      });
    } finally {
      runner.running = false;
      runner.status.running = false;
      runner.status.finishedAt = new Date().toISOString();
    }
  }

  async function processCurrentPage(context) {
    await waitForResultsPage('before page processing');

    const firstRead = readCurrentRows();
    const pageQueue = buildPageQueue(firstRead);
    const currentPageNumber = readCurrentPageNumber();

    runner.status.visibleRows = firstRead.map((row) => {
      return {
        rowNumber: row.rowNumber,
        claimNumber: row.claimNumber,
        hasLink: row.hasLink,
        linkHref: row.linkHref,
        status: row.status,
        billedAmount: row.billedAmount,
        processedDate: row.processedDate,
        firstServiceDate: row.firstServiceDate
      };
    });

    for (let queueIndex = 0; queueIndex < pageQueue.length; queueIndex += 1) {
      if (runner.stopRequested) {
        return;
      }

      const row = pageQueue[queueIndex];

      if (context.useCsvTargets && !context.targetClaimNumbers.includes(row.claimNumber)) {
        continue;
      }

      runner.status.currentClaimNumber = row.claimNumber;

      if (!row.claimNumber) {
        runner.status.rowsSeen += 1;

        addSkippedClaim({
          claimNumber: '',
          reason: `Row ${row.rowNumber} has no claim number.`
        });

        continue;
      }

      if (isClaimAlreadyHandled(row.claimNumber)) {
        continue;
      }

      runner.status.rowsSeen += 1;

      if (!row.hasLink) {
        addSkippedClaim({
          claimNumber: row.claimNumber,
          reason: 'Claim number is plain text, not a clickable link.'
        });

        continue;
      }

      if (runner.status.completedClaims.includes(row.claimNumber)) {
        continue;
      }

      try {
        await processLinkedClaim(row, {
          delayAfterClaimOpenMs: context.delayAfterClaimOpenMs,
          delayAfterPdfMs: context.delayAfterPdfMs
        });
        await ensureOnResultsPageNumber(currentPageNumber);
        await waitAfterResultsReturnDelay(context.delayAfterResultsReturnMs);
      } catch (error) {
        runner.status.errors.push({
          claimNumber: row.claimNumber,
          message: error.message,
          at: new Date().toISOString()
        });

        runner.status.message = `Failed on ${row.claimNumber}. Continuing with the next claim.`;
        await recoverToResultsPage();
        await ensureOnResultsPageNumber(currentPageNumber);
        await waitAfterResultsReturnDelay(context.delayAfterResultsReturnMs);
      }
    }
  }

  function buildPageQueue(rows) {
    const seenClaimNumbers = new Set();
    const queue = [];

    // Capture a stable claim queue once per page. UHC rebuilds its table after Back, so relying
    // on row indexes after every claim can make later rows look like they disappeared.
    rows.forEach((row) => {
      if (!row.claimNumber) {
        return;
      }

      if (seenClaimNumbers.has(row.claimNumber)) {
        return;
      }

      seenClaimNumbers.add(row.claimNumber);
      queue.push(row);
    });

    return queue;
  }

  async function processLinkedClaim(row, delays) {
    runner.status.message = `Opening claim ${row.claimNumber}...`;

    const link = findClaimLink(row.claimNumber);

    if (!link) {
      if (!row.linkHref) {
        addSkippedClaim({
          claimNumber: row.claimNumber,
          reason: 'The claim was marked as linked, but the link could not be found again and no stored URL was available.'
        });

        return;
      }

      navigateToStoredClaimUrl(row);
    } else {
      openClaimLink(link);
    }

    await waitForClaimDetailsPage(row.claimNumber);
    await waitForClaimDetailsDelay(row.claimNumber, delays.delayAfterClaimOpenMs);

    runner.status.message = `Generating reference PDF for ${row.claimNumber}...`;

    await clickPrintReferenceButton();

    await chrome.runtime.sendMessage({
      type: 'SET_ACTIVE_DOWNLOAD_CLAIM',
      claimNumber: row.claimNumber
    });

    await clickSaveAsPdfButton();
    await sleep(delays.delayAfterPdfMs);

    runner.status.completedClaims.push(row.claimNumber);
    runner.status.pdfClicks += 1;
    runner.status.message = `Saved PDF for ${row.claimNumber}. Returning to results...`;

    await goBackToResults();
  }

  function addSkippedClaim(entry) {
    const claimNumber = entry.claimNumber || '';
    const reason = entry.reason || '';

    const alreadyLogged = runner.status.skipped.some((existingEntry) => {
      if ((existingEntry.claimNumber || '') !== claimNumber) {
        return false;
      }

      if ((existingEntry.reason || '') !== reason) {
        return false;
      }

      return true;
    });

    if (alreadyLogged) {
      return;
    }

    runner.status.skipped.push({
      claimNumber,
      reason
    });
  }

  function isClaimAlreadyHandled(claimNumber) {
    if (!claimNumber) {
      return false;
    }

    if (runner.status.completedClaims.includes(claimNumber)) {
      return true;
    }

    return runner.status.skipped.some((entry) => {
      return entry.claimNumber === claimNumber;
    });
  }

  function readCurrentRows() {
    // Never parse claim-summary content as search results. UHC keeps some repeated headings and
    // links on the summary page, and those were being mistaken for table rows immediately after Back.
    if (!isResultsPage()) {
      return [];
    }

    const linkRows = readRowsFromClaimLinks();

    if (linkRows.length > 0) {
      return linkRows;
    }

    const tableRows = findClaimTableRows();

    if (tableRows.length > 0) {
      const rows = readRowsFromRowElements(tableRows);

      if (rows.length > 0) {
        return rows;
      }
    }

    return readRowsFromFlatClaimCells();
  }

  function readRowsFromClaimLinks() {
    const links = Array.from(document.querySelectorAll('a[data-testid^="claim-number-link"], a[href*="/summary/"], a[href*="#/claims/summary"]'));
    const rows = [];
    const seenRows = new Set();

    // This is the most reliable UHC path: start from the actual clickable claim link,
    // find its row number, then read the other cells in that same generated row.
    links.forEach((link, index) => {
      const claimCell = link.closest('td, [role="cell"]');

      if (!claimCell) {
        return;
      }

      const rowNumber = readRowNumberFromCell(claimCell);
      const rowKey = String(rowNumber || index + 1);

      if (seenRows.has(rowKey)) {
        return;
      }

      seenRows.add(rowKey);

      const cells = findCellsForClaimCell(claimCell);
      const row = buildClaimRowFromKnownClaimCell(cells, claimCell, rowNumber || index + 1);

      if (!row) {
        return;
      }

      rows.push(row);
    });

    readRowsFromPlainClaimCells(seenRows).forEach((row) => {
      rows.push(row);
    });

    rows.sort((first, second) => {
      return first.rowNumber - second.rowNumber;
    });

    return rows;
  }

  function readRowsFromPlainClaimCells(seenRows) {
    const cells = Array.from(document.querySelectorAll('[tableid="claims-results"][role="cell"], td[tableid="claims-results"], [id="claims-results"][role="cell"]'));
    const rows = [];

    cells.forEach((cell, index) => {
      const rowNumber = readRowNumberFromCell(cell);

      if (!rowNumber) {
        return;
      }

      if (seenRows.has(String(rowNumber))) {
        return;
      }

      const columnNumber = readColumnNumberFromCell(cell);

      // In the UHC table we inspected, the claim-number column is generated as col-4.
      // This pass catches plain-text claim rows, such as misdirected claims with no link.
      if (columnNumber !== 4) {
        return;
      }

      const claimNumber = cleanText(cell.textContent);

      if (!looksLikeClaimNumber(claimNumber)) {
        return;
      }

      const rowCells = findCellsForClaimCell(cell);
      const row = buildClaimRowFromKnownClaimCell(rowCells, cell, rowNumber || index + 1);

      if (!row) {
        return;
      }

      seenRows.add(String(rowNumber));
      rows.push(row);
    });

    return rows;
  }

  function readRowsFromRowElements(tableRows) {
    const rows = [];

    // UHC can render the results as real rows or as role-based rows. In both cases, read the
    // cells from left to right and let buildClaimRow decide which cell contains the claim link.
    tableRows.forEach((tableRow, index) => {
      const cells = findCellsInsideRow(tableRow);

      const row = buildClaimRow(cells, index + 1);

      if (!row) {
        return;
      }

      rows.push(row);
    });

    return rows;
  }

  function readRowsFromFlatClaimCells() {
    const cells = Array.from(document.querySelectorAll('[tableid="claims-results"][role="cell"], td[tableid="claims-results"], [id="claims-results"][role="cell"]'));
    const groupedCells = new Map();

    // Some Abyss data tables put the row number only in generated class names like
    // "abyss-table-cell-col-4-row-1". This fallback groups those cells back into rows.
    cells.forEach((cell) => {
      const rowNumber = readRowNumberFromCell(cell);

      if (!rowNumber) {
        return;
      }

      if (!groupedCells.has(rowNumber)) {
        groupedCells.set(rowNumber, []);
      }

      groupedCells.get(rowNumber).push(cell);
    });

    const rowNumbers = Array.from(groupedCells.keys()).sort((first, second) => {
      return first - second;
    });

    const rows = [];

    rowNumbers.forEach((rowNumber) => {
      const rowCells = groupedCells.get(rowNumber);
      const sortedCells = sortCellsByColumn(rowCells);
      const row = buildClaimRow(sortedCells, rowNumber);

      if (!row) {
        return;
      }

      rows.push(row);
    });

    return rows;
  }

  function findClaimTableRows() {
    const claimsTable = findClaimsTableRoot();
    let allRows = [];

    // UHC renders duplicate column structures for sizing/accessibility. Reading only the actual
    // results table body keeps us from treating cloned plain-text cells as real claim rows.
    if (claimsTable) {
      allRows = Array.from(claimsTable.querySelectorAll('tbody tr'));
    }

    if (allRows.length === 0 && claimsTable) {
      allRows = Array.from(claimsTable.querySelectorAll('tr'));
    }

    if (allRows.length === 0) {
      allRows = Array.from(document.querySelectorAll('tr'));
    }

    const claimRows = [];

    allRows.forEach((row) => {
      const cells = findCellsInsideRow(row);

      if (cells.length < 3) {
        return;
      }

      if (!looksLikeClaimDataRow(cells)) {
        return;
      }

      const rowText = cleanText(row.textContent);

      if (!rowText) {
        return;
      }

      if (rowText.toLowerCase().includes('processed date')) {
        return;
      }

      claimRows.push(row);
    });

    return dedupeRowsByClaimAndAccount(claimRows);
  }

  function findClaimsTableRoot() {
    const directTable = document.querySelector('table#claims-results, table[tableid="claims-results"]');

    if (directTable) {
      return directTable;
    }

    const claimNumberCell = document.querySelector('[tableid="claims-results"][role="cell"], td[tableid="claims-results"], a[data-testid^="claim-number-link"]');

    if (!claimNumberCell) {
      return null;
    }

    const tableRoot = claimNumberCell.closest('.abyss-data-table-root, table, [role="table"], [role="grid"]');

    if (tableRoot) {
      return tableRoot;
    }

    return null;
  }

  function findCellsInsideRow(row) {
    const cells = Array.from(row.querySelectorAll('td, [role="cell"]'));

    return sortCellsByColumn(cells);
  }

  function buildClaimRow(cells, rowNumber) {
    if (cells.length < 3) {
      return null;
    }

    const claimCell = findClaimCell(cells);

    if (!claimCell) {
      return null;
    }

    return buildClaimRowFromKnownClaimCell(cells, claimCell, rowNumber);
  }

  function buildClaimRowFromKnownClaimCell(cells, claimCell, rowNumber) {
    const claimLink = findClaimLinkInsideCell(claimCell);
    let claimNumber = cleanText(claimCell.textContent);

    if (claimLink) {
      claimNumber = cleanText(claimLink.textContent);
    }

    if (!claimNumber) {
      return null;
    }

    const claimIndex = cells.indexOf(claimCell);
    const values = readClaimRowValues(cells, claimIndex);

    return {
      rowNumber,
      claimNumber,
      hasLink: Boolean(claimLink),
      linkHref: readLinkHref(claimLink),
      processedDate: values.processedDate,
      patientName: values.patientName,
      firstServiceDate: values.firstServiceDate,
      billedAmount: values.billedAmount,
      paidAmount: values.paidAmount,
      memberId: values.memberId,
      patientAccountNumber: values.patientAccountNumber,
      status: values.status
    };
  }

  function readClaimRowValues(cells, claimIndex) {
    const dateValues = [];
    const moneyValues = [];

    cells.forEach((cell) => {
      const text = cleanText(cell.textContent);

      if (/^\d{2}\/\d{2}\/\d{4}$/.test(text)) {
        dateValues.push(text);
      }

      if (/^\$[\d,]+\.\d{2}$/.test(text)) {
        moneyValues.push(text);
      }
    });

    const values = {
      processedDate: '',
      patientName: '',
      firstServiceDate: '',
      billedAmount: '',
      paidAmount: '',
      memberId: '',
      patientAccountNumber: '',
      status: ''
    };

    if (dateValues[0]) {
      values.processedDate = dateValues[0];
    }

    if (dateValues[1]) {
      values.firstServiceDate = dateValues[1];
    }

    if (moneyValues[0]) {
      values.billedAmount = moneyValues[0];
    }

    if (moneyValues[1]) {
      values.paidAmount = moneyValues[1];
    }

    if (claimIndex > 0) {
      values.patientName = readCellText(cells, claimIndex - 1);
    }

    if (claimIndex + 4 < cells.length) {
      values.memberId = readCellText(cells, claimIndex + 4);
    }

    if (claimIndex + 5 < cells.length) {
      values.patientAccountNumber = readCellText(cells, claimIndex + 5);
    }

    if (cells.length > 0) {
      values.status = readCellText(cells, cells.length - 1);
    }

    return values;
  }

  function looksLikeClaimDataRow(cells) {
    const processedDate = readCellText(cells, 0);
    const claimCell = findClaimCell(cells);

    if (!/^\d{2}\/\d{2}\/\d{4}$/.test(processedDate)) {
      return false;
    }

    if (!claimCell) {
      return false;
    }

    return true;
  }

  function findClaimCell(cells) {
    for (let index = 0; index < cells.length; index += 1) {
      const cell = cells[index];
      const link = findClaimLinkInsideCell(cell);

      if (link) {
        return cell;
      }
    }

    if (cells[2]) {
      return cells[2];
    }

    return null;
  }

  function looksLikeClaimNumber(value) {
    const text = cleanText(value);

    if (/^[A-Z0-9]{6,20}$/i.test(text)) {
      return true;
    }

    return false;
  }

  function findCellsForClaimCell(claimCell) {
    const rowNumber = readRowNumberFromCell(claimCell);
    const row = claimCell.closest('tr, [role="row"]');

    if (row) {
      const rowCells = findCellsInsideRow(row);

      if (rowCells.length > 0) {
        return rowCells;
      }
    }

    if (rowNumber) {
      const sameRowCells = Array.from(document.querySelectorAll('[tableid="claims-results"][role="cell"], td[tableid="claims-results"], [id="claims-results"][role="cell"]')).filter((cell) => {
        return readRowNumberFromCell(cell) === rowNumber;
      });

      return sortCellsByColumn(sameRowCells);
    }

    return [claimCell];
  }

  function findClaimLinkInsideCell(claimCell) {
    const selectors = [
      'a[data-testid^="claim-number-link"]',
      'a.abyss-link-root',
      'a[href*="/summary/"]',
      'a[href*="summary"]'
    ];

    for (let index = 0; index < selectors.length; index += 1) {
      const link = claimCell.querySelector(selectors[index]);

      if (link) {
        return link;
      }
    }

    return null;
  }

  function dedupeRowsByClaimAndAccount(rows) {
    const seenKeys = new Set();
    const uniqueRows = [];

    rows.forEach((row) => {
      const cells = Array.from(row.querySelectorAll('td'));
      const keyParts = [
        readCellText(cells, 0),
        readCellText(cells, 2),
        readCellText(cells, 7)
      ];
      const key = keyParts.join('|');

      if (seenKeys.has(key)) {
        return;
      }

      seenKeys.add(key);
      uniqueRows.push(row);
    });

    return uniqueRows;
  }

  function sortCellsByColumn(cells) {
    return cells.slice().sort((first, second) => {
      const firstColumn = readColumnNumberFromCell(first);
      const secondColumn = readColumnNumberFromCell(second);

      if (firstColumn && secondColumn && firstColumn !== secondColumn) {
        return firstColumn - secondColumn;
      }

      const firstRect = first.getBoundingClientRect();
      const secondRect = second.getBoundingClientRect();

      if (firstRect.left !== secondRect.left) {
        return firstRect.left - secondRect.left;
      }

      return 0;
    });
  }

  function readRowNumberFromCell(cell) {
    const ariaRowIndex = Number(cell.getAttribute('aria-rowindex'));

    if (Number.isFinite(ariaRowIndex) && ariaRowIndex > 0) {
      return ariaRowIndex;
    }

    const className = String(cell.className || '');
    const match = className.match(/(?:^|-|\s)row-(\d+)(?:$|-|\s)/);

    if (!match) {
      return 0;
    }

    return Number(match[1]);
  }

  function readColumnNumberFromCell(cell) {
    const ariaColumnIndex = Number(cell.getAttribute('aria-colindex'));

    if (Number.isFinite(ariaColumnIndex) && ariaColumnIndex > 0) {
      return ariaColumnIndex;
    }

    const className = String(cell.className || '');
    const match = className.match(/(?:^|-|\s)col-(\d+)(?:$|-|\s)/);

    if (!match) {
      return 0;
    }

    return Number(match[1]);
  }

  function findClaimLink(claimNumber) {
    const links = Array.from(document.querySelectorAll('a[data-testid^="claim-number-link"], a.abyss-link-root, a[href*="/summary/"], a[href*="summary"]'));

    for (let index = 0; index < links.length; index += 1) {
      const link = links[index];
      const linkText = cleanText(link.textContent);

      if (linkText === claimNumber) {
        return link;
      }
    }

    return null;
  }

  function openClaimLink(link) {
    // Let UHC's own single-page-app router handle the link. A forced location change can
    // reload the whole portal and stop the current batch runner.
    clickElement(link);
  }

  function navigateToStoredClaimUrl(row) {
    const destination = buildClaimSummaryHashUrl(row.linkHref);

    if (!destination) {
      throw new Error(`Could not build stored claim URL for ${row.claimNumber}.`);
    }

    runner.status.message = `Opening claim ${row.claimNumber} from stored link...`;
    window.location.href = destination;
  }

  function buildClaimSummaryHashUrl(href) {
    if (!href) {
      return '';
    }

    const parsedUrl = new URL(href, window.location.origin);

    if (parsedUrl.hash.includes('/claims/summary/')) {
      return parsedUrl.href;
    }

    if (parsedUrl.pathname.startsWith('/summary/')) {
      return `${window.location.origin}/#/claims${parsedUrl.pathname}${parsedUrl.search}`;
    }

    if (parsedUrl.pathname.startsWith('/claims/summary/')) {
      return `${window.location.origin}/#${parsedUrl.pathname}${parsedUrl.search}`;
    }

    return parsedUrl.href;
  }

  function readLinkHref(link) {
    if (!link) {
      return '';
    }

    return link.href || link.getAttribute('href') || '';
  }

  async function clickPrintReferenceButton() {
    const button = await waitForElement(() => {
      return findPrintReferenceButton();
    }, 30000, 'Could not find Print / Generate a Reference Number.');

    runner.status.message = 'Found Print / Generate a Reference Number. Clicking it...';
    clickElement(button);
    await sleep(250);
  }

  function findPrintReferenceButton() {
    const byTestId = document.querySelector('button[data-testid="print-button-action-abyss-link-root"], button#print-button-action, [data-testid="print-button-action-abyss-link-root"]');

    if (byTestId) {
      return findClickableAncestor(byTestId);
    }

    return findClickableByText('Print / Generate a Reference Number');
  }

  async function clickSaveAsPdfButton() {
    const button = await waitForElement(() => {
      const byTestId = document.querySelector('button[data-testid="sde-save-pdf-abyss-button-root"], [data-testid="sde-save-pdf-abyss-button-content-container"]');

      if (byTestId) {
        return findClickableAncestor(byTestId);
      }

      return findClickableByText('Save as PDF');
    }, 30000, 'Could not find Save as PDF.');

    runner.status.message = 'Found Save as PDF. Clicking it...';
    clickElement(button);
    await sleep(250);
  }

  async function goBackToResults() {
    const backButton = await waitForElement(() => {
      const byTestId = document.querySelector('button[data-testid="header-back-button-abyss-button-root"]');

      if (byTestId) {
        return byTestId;
      }

      return findClickableByLabel('Back');
    }, 30000, 'Could not find the claim details Back button.');

    clickElement(backButton);
    await waitForResultsPage('after claim back button');
  }

  async function recoverToResultsPage() {
    const pageText = readCurrentPageText();

    if (pageText.toLowerCase().includes('showing')) {
      return;
    }

    const backButton = document.querySelector('button[data-testid="header-back-button-abyss-button-root"]');

    if (backButton) {
      clickElement(backButton);
      await waitForResultsPage('recover after back button');
      return;
    }

    window.history.back();
    await waitForResultsPage('recover after browser history');
  }

  async function setSafePageSizeIfAvailable() {
    const pageSizeButton = findPageSizeButton();

    if (!pageSizeButton) {
      return;
    }

    const currentValue = cleanText(pageSizeButton.textContent);

    if (currentValue === '25') {
      return;
    }

    runner.status.message = 'Checking whether UHC can show 25 results per page...';
    clickElement(pageSizeButton);
    await sleep(300);

    const option = await waitForOptionalElement(() => {
      return findPageSizeOption('25');
    }, 2000);

    if (!option) {
      clickElement(pageSizeButton);
      return;
    }

    clickElement(option);

    try {
      await waitForCondition(() => {
        const newPageSizeButton = findPageSizeButton();

        if (!newPageSizeButton) {
          return false;
        }

        return cleanText(newPageSizeButton.textContent) === '25';
      }, 10000, 'The results-per-page value did not update.');
    } catch (error) {
      runner.status.errors.push({
        claimNumber: '',
        message: error.message,
        at: new Date().toISOString()
      });
    }
  }

  async function goToNextPage() {
    const beforeText = readCurrentPageText();
    const beforeFirstClaim = readFirstVisibleClaimNumber();
    const nextButton = findNextPageButton();

    if (!nextButton) {
      return false;
    }

    runner.status.message = 'Moving to the next UHC results page...';
    clickElement(nextButton);

    try {
      await waitForCondition(() => {
        const afterText = readCurrentPageText();
        const afterFirstClaim = readFirstVisibleClaimNumber();

        if (!afterText && !afterFirstClaim) {
          return false;
        }

        if (afterText && afterText !== beforeText) {
          return true;
        }

        if (afterFirstClaim && afterFirstClaim !== beforeFirstClaim) {
          return true;
        }

        return false;
      }, 30000, 'The next page button was clicked, but the page did not change.');
    } catch (error) {
      runner.status.errors.push({
        claimNumber: '',
        message: error.message,
        at: new Date().toISOString()
      });

      return false;
    }

    await waitForResultsPage('after next page');
    return true;
  }

  async function ensureOnResultsPageNumber(expectedPageNumber) {
    if (!expectedPageNumber) {
      await waitForResultsPage('after claim return');
      return;
    }

    await waitForResultsPage(`after claim return to page ${expectedPageNumber}`);

    const currentPageNumber = readCurrentPageNumber();

    if (currentPageNumber === expectedPageNumber) {
      return;
    }

    const pageButton = findPageNumberButton(expectedPageNumber);

    if (!pageButton) {
      runner.status.errors.push({
        claimNumber: runner.status.currentClaimNumber || '',
        message: `Returned to page ${currentPageNumber || 'unknown'} and could not find button for page ${expectedPageNumber}.`,
        at: new Date().toISOString()
      });

      return;
    }

    runner.status.message = `Restoring UHC results page ${expectedPageNumber}...`;
    clickElement(pageButton);

    await waitForCondition(() => {
      return readCurrentPageNumber() === expectedPageNumber;
    }, 15000, `Could not restore UHC results page ${expectedPageNumber}.`);

    await waitForResultsPage(`restored page ${expectedPageNumber}`);
  }

  function findNextPageButton() {
    const bottomNextButton = document.querySelector('nav[aria-label="bottom pagination"] button[aria-label="next page"], nav[aria-label="top pagination"] button[aria-label="next page"], button.abyss-pagination-arrow[aria-label="next page"]');

    if (bottomNextButton && !isDisabled(bottomNextButton)) {
      return bottomNextButton;
    }

    const buttons = Array.from(document.querySelectorAll('button'));
    const candidates = [];

    buttons.forEach((button) => {
      const label = cleanText(button.getAttribute('aria-label') || button.textContent).toLowerCase();

      if (!label.includes('next')) {
        return;
      }

      if (isDisabled(button)) {
        return;
      }

      candidates.push(button);
    });

    if (candidates.length === 0) {
      return null;
    }

    return candidates[candidates.length - 1];
  }

  function findPageNumberButton(pageNumber) {
    const selector = `nav[aria-label="bottom pagination"] button[aria-label="Page ${pageNumber}"], nav[aria-label="top pagination"] button[aria-label="Page ${pageNumber}"], button[aria-label="Page ${pageNumber}"]`;
    const button = document.querySelector(selector);

    if (button && !isDisabled(button)) {
      return button;
    }

    return null;
  }

  function findPageSizeButton() {
    const buttons = Array.from(document.querySelectorAll('button[role="combobox"], button.abyss-pagination-page-size-select-input, button[class*="pagination-page-size"]'));

    for (let index = 0; index < buttons.length; index += 1) {
      const button = buttons[index];
      const text = cleanText(button.textContent);

      if (/^\d+$/.test(text)) {
        return button;
      }
    }

    return null;
  }

  function findPageSizeOption(value) {
    const elements = Array.from(document.querySelectorAll('[role="option"], li, button, div'));

    for (let index = 0; index < elements.length; index += 1) {
      const element = elements[index];

      if (cleanText(element.textContent) === value) {
        return element;
      }
    }

    return null;
  }

  function findLargestNumericListboxOption() {
    const options = Array.from(document.querySelectorAll('[role="option"]'));
    let bestOption = null;
    let bestValue = 0;

    options.forEach((option) => {
      const value = Number(cleanText(option.textContent));

      if (!Number.isFinite(value)) {
        return;
      }

      if (value <= bestValue) {
        return;
      }

      bestValue = value;
      bestOption = option;
    });

    return bestOption;
  }

  function readFirstVisibleClaimNumber() {
    const rows = readCurrentRows();

    if (rows.length === 0) {
      return '';
    }

    return rows[0].claimNumber || '';
  }

  function readCurrentPageNumber() {
    const activeButton = document.querySelector('nav[aria-label="bottom pagination"] button[aria-current="true"], nav[aria-label="top pagination"] button[aria-current="true"], button[aria-current="true"]');

    if (activeButton) {
      const label = cleanText(activeButton.getAttribute('aria-label') || activeButton.textContent);
      const labelMatch = label.match(/(\d+)/);

      if (labelMatch) {
        return Number(labelMatch[1]);
      }
    }

    const range = readCurrentResultsRange();

    if (!range) {
      return 0;
    }

    const pageSize = range.end - range.start + 1;

    if (pageSize <= 0) {
      return 0;
    }

    return Math.floor((range.start - 1) / pageSize) + 1;
  }

  function readCurrentResultsRange() {
    const pageText = readCurrentPageText();
    const match = pageText.match(/showing\s+([\d,]+)\s*-\s*([\d,]+)\s+of\s+([\d,]+)\s+results/i);

    if (!match) {
      return null;
    }

    return {
      start: Number(match[1].replace(/,/g, '')),
      end: Number(match[2].replace(/,/g, '')),
      total: Number(match[3].replace(/,/g, ''))
    };
  }

  function shouldStopAfterCurrentPage(useCsvTargets, targetClaimNumbers) {
    if (useCsvTargets) {
      const completedAndSkipped = new Set();

      runner.status.completedClaims.forEach((claimNumber) => {
        completedAndSkipped.add(claimNumber);
      });

      runner.status.skipped.forEach((entry) => {
        if (entry.claimNumber) {
          completedAndSkipped.add(entry.claimNumber);
        }
      });

      for (let index = 0; index < targetClaimNumbers.length; index += 1) {
        const claimNumber = targetClaimNumbers[index];

        if (!completedAndSkipped.has(claimNumber)) {
          return false;
        }
      }

      return true;
    }

    if (runner.status.totalResults > 0 && countHandledClaims() >= runner.status.totalResults) {
      return true;
    }

    return false;
  }

  function countHandledClaims() {
    const handledClaims = new Set();

    runner.status.completedClaims.forEach((claimNumber) => {
      if (claimNumber) {
        handledClaims.add(claimNumber);
      }
    });

    runner.status.skipped.forEach((entry) => {
      if (entry.claimNumber) {
        handledClaims.add(entry.claimNumber);
      }
    });

    return handledClaims.size;
  }

  async function waitForResultsPage(context) {
    const startedAt = Date.now();
    let lastDebugUpdate = 0;

    while (Date.now() - startedAt < 30000) {
      const rows = readCurrentRows();
      const pageText = readCurrentPageText();
      const debug = readResultsDebug(rows, pageText);

      runner.status.lastReadDebug = debug;

      if (Date.now() - lastDebugUpdate > 1000) {
        runner.status.message = `Reading UHC results table (${context}): ${debug.summary}`;
        lastDebugUpdate = Date.now();
      }

      // Rows are the important requirement, but only after UHC has actually returned to the
      // results route. Without this guard, summary-page fragments can be misread as table rows.
      if (isResultsPage() && rows.length > 0) {
        if (!runner.status.currentPage && pageText) {
          runner.status.currentPage = pageText;
        }

        return;
      }

      await sleep(250);
    }

    const finalRows = readCurrentRows();
    const finalPageText = readCurrentPageText();
    const finalDebug = readResultsDebug(finalRows, finalPageText);
    runner.status.lastReadDebug = finalDebug;

    throw new Error(`Could not find readable UHC claim rows after 30 seconds. ${finalDebug.summary}`);
  }

  function readResultsDebug(rows, pageText) {
    const claimLinks = document.querySelectorAll('a[data-testid^="claim-number-link"], a[href*="/summary/"], a[href*="#/claims/summary"]').length;
    const tableCells = document.querySelectorAll('[tableid="claims-results"][role="cell"], td[tableid="claims-results"], [id="claims-results"][role="cell"]').length;
    const tableRows = document.querySelectorAll('table#claims-results tr, table[tableid="claims-results"] tr, [role="row"]').length;
    let currentUrlMode = 'unknown page';

    if (window.location.href.includes('/claims/results/')) {
      currentUrlMode = 'results page';
    }

    if (window.location.href.includes('/claims/summary/')) {
      currentUrlMode = 'summary page';
    }

    return {
      summary: `${rows.length} parsed rows, ${claimLinks} claim links, ${tableCells} claim cells, ${tableRows} row nodes, page text "${pageText || 'none'}", ${currentUrlMode}`,
      parsedRows: rows.length,
      claimLinks,
      tableCells,
      tableRows,
      pageText,
      currentUrlMode,
      url: window.location.href
    };
  }

  function isResultsPage() {
    const url = window.location.href;

    if (url.includes('/claims/results/')) {
      return true;
    }

    if (url.includes('#/claims/results/')) {
      return true;
    }

    return false;
  }

  async function waitForClaimDetailsPage(claimNumber) {
    await waitForCondition(() => {
      if (!isClaimSummaryPage()) {
        return false;
      }

      const printButton = findPrintReferenceButton();

      if (!printButton) {
        return false;
      }

      return true;
    }, 30000, `Claim ${claimNumber} did not open.`);
  }

  async function waitForClaimDetailsReady(claimNumber) {
    const startedAt = Date.now();
    let lastStatusUpdate = 0;

    while (Date.now() - startedAt < 30000) {
      const loadStatus = readClaimDetailsLoadStatus();

      if (loadStatus.ready) {
        runner.status.message = `Claim ${claimNumber} finished loading.`;
        return;
      }

      if (Date.now() - lastStatusUpdate > 1000) {
        runner.status.message = `Waiting for claim ${claimNumber} to finish loading: ${loadStatus.summary}`;
        lastStatusUpdate = Date.now();
      }

      await sleep(500);
    }

    const finalStatus = readClaimDetailsLoadStatus();

    runner.status.errors.push({
      claimNumber,
      message: `Timed out waiting for all claim sections to finish loading. Continuing anyway. ${finalStatus.summary}`,
      at: new Date().toISOString()
    });
  }

  async function waitForClaimDetailsDelay(claimNumber, delayMs) {
    if (delayMs <= 0) {
      return;
    }

    runner.status.message = `Waiting ${formatDelaySeconds(delayMs)} seconds for claim ${claimNumber} to load before printing...`;
    await sleep(delayMs);
  }

  async function waitAfterResultsReturnDelay(delayMs) {
    if (delayMs <= 0) {
      return;
    }

    runner.status.message = `Waiting ${formatDelaySeconds(delayMs)} seconds for the UHC results table to settle...`;
    await sleep(delayMs);
  }

  function readClaimDetailsLoadStatus() {
    const pageText = document.body ? document.body.innerText : '';
    const retrieveMatches = pageText.match(/Please wait while we retrieve/gi);
    let retrieveCount = 0;

    if (retrieveMatches) {
      retrieveCount = retrieveMatches.length;
    }

    const busyCount = countVisibleElements('[aria-busy="true"]');
    const progressCount = countVisibleElements('[role="progressbar"], .abyss-loading-overlay-root');
    const printButton = findPrintReferenceButton();
    const onSummaryPage = isClaimSummaryPage();
    const ready = onSummaryPage && Boolean(printButton) && retrieveCount === 0 && busyCount === 0 && progressCount === 0;

    return {
      ready,
      retrieveCount,
      busyCount,
      progressCount,
      summary: `${retrieveCount} retrieve messages, ${busyCount} busy elements, ${progressCount} loading overlays`
    };
  }

  function countVisibleElements(selector) {
    const elements = Array.from(document.querySelectorAll(selector));
    let count = 0;

    elements.forEach((element) => {
      if (isElementVisible(element)) {
        count += 1;
      }
    });

    return count;
  }

  function isElementVisible(element) {
    const style = window.getComputedStyle(element);

    if (style.display === 'none') {
      return false;
    }

    if (style.visibility === 'hidden') {
      return false;
    }

    const rect = element.getBoundingClientRect();

    if (rect.width === 0 || rect.height === 0) {
      return false;
    }

    return true;
  }

  function isClaimSummaryPage() {
    const url = window.location.href;

    if (url.includes('/claims/summary/')) {
      return true;
    }

    if (url.includes('#/claims/summary/')) {
      return true;
    }

    return false;
  }

  function readTotalResultsCount() {
    const pageText = readCurrentPageText();
    const match = pageText.match(/of\s+([\d,]+)\s+results/i);

    if (!match) {
      return 0;
    }

    return Number(match[1].replace(/,/g, ''));
  }

  function readCurrentPageText() {
    const candidates = Array.from(document.querySelectorAll('[role="status"], .abyss-pagination-results-text, p'));

    for (let index = 0; index < candidates.length; index += 1) {
      const text = cleanText(candidates[index].textContent);

      if (/showing\s+\d+/i.test(text) && /results/i.test(text)) {
        return text;
      }
    }

    return '';
  }

  function findClickableByText(text) {
    const targetText = cleanText(text).toLowerCase();
    const elements = Array.from(document.querySelectorAll('button, a, [role="button"], span, div'));

    for (let index = 0; index < elements.length; index += 1) {
      const element = elements[index];
      const elementText = cleanText(element.textContent).toLowerCase();

      if (elementText === targetText || elementText.includes(targetText)) {
        return findClickableAncestor(element);
      }
    }

    return null;
  }

  function findClickableByLabel(label) {
    const labelText = String(label || '').toLowerCase();
    const elements = Array.from(document.querySelectorAll('button, a, [role="button"]'));

    for (let index = 0; index < elements.length; index += 1) {
      const element = elements[index];
      const ariaLabel = String(element.getAttribute('aria-label') || '').toLowerCase();
      const text = cleanText(element.textContent).toLowerCase();

      if (ariaLabel === labelText || text === labelText) {
        return element;
      }
    }

    return null;
  }

  function findClickableAncestor(element) {
    const clickable = element.closest('button, a, [role="button"], [tabindex]');

    if (clickable) {
      return clickable;
    }

    return element;
  }

  function clickElement(element) {
    element.scrollIntoView({
      block: 'center',
      inline: 'center'
    });

    if (typeof element.focus === 'function') {
      element.focus({
        preventScroll: true
      });
    }

    element.dispatchEvent(new PointerEvent('pointerover', {
      bubbles: true,
      cancelable: true,
      pointerType: 'mouse',
      view: window
    }));

    element.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      pointerType: 'mouse',
      view: window
    }));

    element.dispatchEvent(new MouseEvent('mouseover', {
      bubbles: true,
      cancelable: true,
      view: window
    }));

    element.dispatchEvent(new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
      view: window
    }));

    element.dispatchEvent(new MouseEvent('mouseup', {
      bubbles: true,
      cancelable: true,
      view: window
    }));

    element.dispatchEvent(new PointerEvent('pointerup', {
      bubbles: true,
      cancelable: true,
      pointerType: 'mouse',
      view: window
    }));

    element.click();
  }

  function isDisabled(element) {
    if (element.disabled) {
      return true;
    }

    if (element.getAttribute('aria-disabled') === 'true') {
      return true;
    }

    return false;
  }

  async function waitForElement(callback, timeoutMs, errorMessage) {
    let foundElement = null;

    await waitForCondition(() => {
      foundElement = callback();

      if (foundElement) {
        return true;
      }

      return false;
    }, timeoutMs, errorMessage);

    return foundElement;
  }

  async function waitForOptionalElement(callback, timeoutMs) {
    const startedAt = Date.now();

    while (Date.now() - startedAt < timeoutMs) {
      const foundElement = callback();

      if (foundElement) {
        return foundElement;
      }

      await sleep(100);
    }

    return null;
  }

  async function waitForCondition(callback, timeoutMs, errorMessage) {
    const startedAt = Date.now();

    while (Date.now() - startedAt < timeoutMs) {
      if (callback()) {
        return;
      }

      await sleep(250);
    }

    throw new Error(errorMessage);
  }

  function sleep(ms) {
    return new Promise((resolve) => {
      window.setTimeout(resolve, ms);
    });
  }

  function cleanText(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
  }

  function readCellText(cells, index) {
    const cell = cells[index];

    if (!cell) {
      return '';
    }

    return cleanText(cell.textContent);
  }

  function normalizeTargetClaims(values) {
    if (!Array.isArray(values)) {
      return [];
    }

    const seen = new Set();
    const normalized = [];

    values.forEach((value) => {
      const claimNumber = cleanText(value);

      if (!claimNumber) {
        return;
      }

      if (seen.has(claimNumber)) {
        return;
      }

      seen.add(claimNumber);
      normalized.push(claimNumber);
    });

    return normalized;
  }

  function readPositiveInteger(value, fallback) {
    const parsed = Number(value);

    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }

    return fallback;
  }

  function readNonNegativeInteger(value, fallback) {
    const parsed = Number(value);

    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed);
    }

    return fallback;
  }

  function formatDelaySeconds(delayMs) {
    const seconds = delayMs / 1000;

    if (Number.isInteger(seconds)) {
      return String(seconds);
    }

    return seconds.toFixed(1);
  }

  function createEmptyStatus() {
    return {
      running: false,
      startedAt: '',
      finishedAt: '',
      message: 'Idle.',
      currentClaimNumber: '',
      currentPage: '',
      pagesVisited: 0,
      totalResults: 0,
      targetClaimCount: 0,
      rowsSeen: 0,
      pdfClicks: 0,
      completedClaims: [],
      skipped: [],
      errors: [],
      visibleRows: [],
      lastReadDebug: null
    };
  }
}());
