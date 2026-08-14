let activeDownload = null;

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) {
    return false;
  }

  if (message.type === 'SET_ACTIVE_DOWNLOAD_CLAIM') {
    activeDownload = {
      claimNumber: sanitizeClaimNumber(message.claimNumber),
      expiresAt: Date.now() + 30000
    };

    sendResponse({
      ok: true
    });

    return true;
  }

  if (message.type === 'CLEAR_ACTIVE_DOWNLOAD_CLAIM') {
    activeDownload = null;

    sendResponse({
      ok: true
    });

    return true;
  }

  return false;
});

chrome.downloads.onDeterminingFilename.addListener((downloadItem, suggest) => {
  if (!activeDownload) {
    suggest();
    return;
  }

  if (Date.now() > activeDownload.expiresAt) {
    activeDownload = null;
    suggest();
    return;
  }

  // UHC's generated PDFs often arrive as a blob or octet-stream before Chrome knows the
  // final MIME type. Since this state is set immediately before clicking "Save as PDF",
  // rename the next download instead of trying to prove it is already a PDF.
  const filename = `UHC Claims/Claim${activeDownload.claimNumber}.pdf`;
  const claimNumber = activeDownload.claimNumber;

  chrome.storage.local.get({
    uhcDownloadHistory: []
  }, (storedValues) => {
    const history = storedValues.uhcDownloadHistory;

    history.unshift({
      claimNumber,
      originalFilename: downloadItem.filename,
      savedFilename: filename,
      mime: downloadItem.mime || '',
      url: downloadItem.url || '',
      savedAt: new Date().toISOString()
    });

    chrome.storage.local.set({
      uhcDownloadHistory: history.slice(0, 250)
    });
  });

  activeDownload = null;

  suggest({
    filename,
    conflictAction: 'uniquify'
  });
});

function sanitizeClaimNumber(value) {
  return String(value || '').replace(/[^a-zA-Z0-9_-]/g, '').trim();
}
