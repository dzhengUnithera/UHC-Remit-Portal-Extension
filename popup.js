const startButton = document.querySelector('#startButton');
const stopButton = document.querySelector('#stopButton');
const refreshButton = document.querySelector('#refreshButton');
const csvFileInput = document.querySelector('#csvFile');
const maxPagesInput = document.querySelector('#maxPages');
const delayAfterClaimOpenMsInput = document.querySelector('#delayAfterClaimOpenMs');
const delayAfterPdfMsInput = document.querySelector('#delayAfterPdfMs');
const delayAfterResultsReturnMsInput = document.querySelector('#delayAfterResultsReturnMs');

const messageElement = document.querySelector('#message');
const pageValue = document.querySelector('#pageValue');
const totalValue = document.querySelector('#totalValue');
const seenValue = document.querySelector('#seenValue');
const pdfValue = document.querySelector('#pdfValue');
const skippedValue = document.querySelector('#skippedValue');
const errorsValue = document.querySelector('#errorsValue');
const rowsOutput = document.querySelector('#rowsOutput');
const logOutput = document.querySelector('#logOutput');

let refreshTimer = null;

startButton.addEventListener('click', async () => {
  await runPopupAction(async () => {
    const tab = await getActiveTab();
    await injectContentScript(tab.id);

    const targetClaimNumbers = await readClaimNumbersFromCsvInput();

    await chrome.tabs.sendMessage(tab.id, {
      type: 'UHC_START',
      options: {
        targetClaimNumbers,
        maxPages: maxPagesInput.value,
        delayAfterClaimOpenMs: delayAfterClaimOpenMsInput.value,
        delayAfterPdfMs: delayAfterPdfMsInput.value,
        delayAfterResultsReturnMs: delayAfterResultsReturnMsInput.value
      }
    });

    await refreshStatus();
    startAutoRefresh();
  });
});

stopButton.addEventListener('click', async () => {
  await runPopupAction(async () => {
    const tab = await getActiveTab();
    await injectContentScript(tab.id);

    await chrome.tabs.sendMessage(tab.id, {
      type: 'UHC_STOP'
    });

    await refreshStatus();
  });
});

refreshButton.addEventListener('click', async () => {
  await refreshStatus();
});

document.addEventListener('DOMContentLoaded', async () => {
  await refreshStatus();
});

async function refreshStatus() {
  await runPopupAction(async () => {
    const tab = await getActiveTab();
    await injectContentScript(tab.id);

    const response = await chrome.tabs.sendMessage(tab.id, {
      type: 'UHC_GET_STATUS'
    });

    if (!response || !response.ok) {
      throw new Error('Could not read extension status from the UHC page.');
    }

    renderStatus(response.status);

    if (response.status.running) {
      startAutoRefresh();
    } else {
      stopAutoRefresh();
    }
  });
}

function renderStatus(status) {
  messageElement.textContent = status.message || 'Idle.';
  pageValue.textContent = status.currentPage || '-';
  totalValue.textContent = String(status.totalResults || 0);
  seenValue.textContent = String(status.rowsSeen || 0);
  pdfValue.textContent = String(status.pdfClicks || 0);
  skippedValue.textContent = String(status.skipped.length || 0);
  errorsValue.textContent = String(status.errors.length || 0);

  rowsOutput.textContent = formatRows(status.visibleRows || []);
  logOutput.textContent = formatLog(status);

  startButton.disabled = Boolean(status.running);
  stopButton.disabled = !status.running;
}

function formatRows(rows) {
  if (rows.length === 0) {
    return 'No rows read yet.';
  }

  const lines = [];

  rows.forEach((row) => {
    let linkText = 'no link';

    if (row.hasLink) {
      linkText = 'link';
    }

    lines.push(`${row.rowNumber}. ${row.claimNumber} | ${linkText} | ${row.billedAmount} | ${row.status}`);
  });

  return lines.join('\n');
}

function formatLog(status) {
  const lines = [];

  if (status.completedClaims.length > 0) {
    lines.push(`Completed: ${status.completedClaims.join(', ')}`);
  }

  if (status.skipped.length > 0) {
    lines.push('Skipped:');

    status.skipped.forEach((entry) => {
      lines.push(`- ${entry.claimNumber || 'unknown'}: ${entry.reason}`);
    });
  }

  if (status.errors.length > 0) {
    lines.push('Errors:');

    status.errors.forEach((entry) => {
      lines.push(`- ${entry.claimNumber || 'unknown'}: ${entry.message}`);
    });
  }

  if (status.lastReadDebug) {
    lines.push(`Debug: ${status.lastReadDebug.summary}`);
  }

  if (lines.length === 0) {
    return 'No run yet.';
  }

  return lines.join('\n');
}

async function readClaimNumbersFromCsvInput() {
  const file = csvFileInput.files[0];

  if (!file) {
    return [];
  }

  const text = await file.text();
  return parseClaimNumbersFromCsv(text);
}

function parseClaimNumbersFromCsv(text) {
  const rows = parseCsv(text);

  if (rows.length === 0) {
    return [];
  }

  const header = rows[0].map((value) => {
    return cleanText(value).toLowerCase();
  });

  let claimColumnIndex = -1;

  for (let index = 0; index < header.length; index += 1) {
    const name = header[index];

    if (name.includes('claim') && name.includes('number')) {
      claimColumnIndex = index;
      break;
    }
  }

  const claimNumbers = [];

  for (let rowIndex = 1; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];

    if (claimColumnIndex >= 0 && row[claimColumnIndex]) {
      claimNumbers.push(cleanText(row[claimColumnIndex]));
      continue;
    }

    row.forEach((value) => {
      const candidate = cleanText(value);

      if (/^(RC)?[A-Z0-9]{6,}$/i.test(candidate)) {
        claimNumbers.push(candidate);
      }
    });
  }

  return dedupeValues(claimNumbers);
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let value = '';
  let inQuotes = false;

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    const nextCharacter = text[index + 1];

    if (character === '"' && inQuotes && nextCharacter === '"') {
      value += '"';
      index += 1;
      continue;
    }

    if (character === '"') {
      inQuotes = !inQuotes;
      continue;
    }

    if (character === ',' && !inQuotes) {
      row.push(value);
      value = '';
      continue;
    }

    if ((character === '\n' || character === '\r') && !inQuotes) {
      if (character === '\r' && nextCharacter === '\n') {
        index += 1;
      }

      row.push(value);
      rows.push(row);
      row = [];
      value = '';
      continue;
    }

    value += character;
  }

  row.push(value);
  rows.push(row);

  return rows.filter((csvRow) => {
    return csvRow.some((cell) => {
      return cleanText(cell);
    });
  });
}

function dedupeValues(values) {
  const seen = new Set();
  const deduped = [];

  values.forEach((value) => {
    const cleanedValue = cleanText(value);

    if (!cleanedValue) {
      return;
    }

    if (seen.has(cleanedValue)) {
      return;
    }

    seen.add(cleanedValue);
    deduped.push(cleanedValue);
  });

  return deduped;
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({
    active: true,
    currentWindow: true
  });

  const tab = tabs[0];

  if (!tab || !tab.id) {
    throw new Error('Could not find the active Chrome tab.');
  }

  if (!tab.url || !tab.url.startsWith('https://secure.uhcprovider.com/')) {
    throw new Error('Open the UHC Secure Provider Portal claims results tab first.');
  }

  return tab;
}

async function injectContentScript(tabId) {
  await chrome.scripting.executeScript({
    target: {
      tabId
    },
    files: [
      'content.js'
    ]
  });
}

async function runPopupAction(callback) {
  try {
    await callback();
  } catch (error) {
    messageElement.textContent = error.message;
  }
}

function startAutoRefresh() {
  if (refreshTimer) {
    return;
  }

  refreshTimer = window.setInterval(async () => {
    await refreshStatus();
  }, 1500);
}

function stopAutoRefresh() {
  if (!refreshTimer) {
    return;
  }

  window.clearInterval(refreshTimer);
  refreshTimer = null;
}

function cleanText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}
