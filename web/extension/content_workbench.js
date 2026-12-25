// Bridge between http://localhost:3456 workbench page and extension background worker

window.addEventListener('message', (event) => {
  if (event.source !== window || !event.data) return;
  const msg = event.data;
  if (msg.source !== 'IP_WORKBENCH_PAGE') return;

  chrome.runtime.sendMessage(
    {
      type: msg.type,
      payload: msg.payload,
    },
    (response) => {
      if (chrome.runtime.lastError) {
        window.postMessage(
          {
            source: 'IP_WORKBENCH_EXT',
            requestId: msg.requestId,
            ok: false,
            error: chrome.runtime.lastError.message,
          },
          '*'
        );
        return;
      }
      window.postMessage(
        {
          source: 'IP_WORKBENCH_EXT',
          requestId: msg.requestId,
          ok: Boolean(response && response.ok),
          data: response ? response.data : null,
          error: response ? response.error : '未知错误',
          code: response ? response.code : '',
        },
        '*'
      );
    }
  );
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'WORKBENCH_REFRESH') {
    window.postMessage(
      {
        source: 'IP_WORKBENCH_EXT',
        type: 'RECORDS_UPDATED',
      },
      '*'
    );
  }
});

function announceReady() {
  window.postMessage({ source: 'IP_WORKBENCH_EXT', type: 'EXT_READY' }, '*');
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', announceReady);
} else {
  announceReady();
}
setTimeout(announceReady, 600);
