// Floating quick-add button on Amazon product pages

(function () {
  if (document.getElementById('ip-workbench-amz-btn')) return;

  function extractCurrentAmazonProduct() {
    const titleEl = document.querySelector('#productTitle') || document.querySelector('h1 span');
    const title = titleEl ? titleEl.textContent.trim() : document.title;

    const brandEl = document.querySelector('#bylineInfo');
    let brand = brandEl ? brandEl.textContent.trim() : '';
    brand = brand.replace(/^(Visit the|Brand:|Store)\s*/i, '').replace(/\s*Store$/i, '').trim();

    let imageUrl = '';
    const imgEl =
      document.querySelector('#landingImage') ||
      document.querySelector('#imgBlkFront') ||
      document.querySelector('#main-image-container img');

    if (imgEl) {
      imageUrl = imgEl.getAttribute('data-old-hires') || '';
      if (!imageUrl) {
        const dyn = imgEl.getAttribute('data-a-dynamic-image');
        if (dyn) {
          try {
            const map = JSON.parse(dyn);
            const entries = Object.entries(map);
            entries.sort((a, b) => (b[1][0] || 0) * (b[1][1] || 0) - (a[1][0] || 0) * (a[1][1] || 0));
            if (entries.length > 0) imageUrl = entries[0][0];
          } catch {}
        }
      }
      if (!imageUrl) imageUrl = imgEl.src || '';
    }

    const asinMatch =
      location.pathname.match(/\/dp\/([A-Z0-9]{10})/i) ||
      location.pathname.match(/\/gp\/product\/([A-Z0-9]{10})/i);
    const asinInput = document.querySelector('input#ASIN');
    const asin = (asinMatch ? asinMatch[1] : asinInput ? asinInput.value : '').toUpperCase();

    const host = location.hostname.toLowerCase();
    let site = 'US';
    if (host.includes('amazon.co.uk')) site = 'GB';
    else if (host.includes('amazon.de')) site = 'DE';
    else if (host.includes('amazon.fr')) site = 'FR';
    else if (host.includes('amazon.it')) site = 'IT';
    else if (host.includes('amazon.es')) site = 'ES';
    else if (host.includes('amazon.co.jp')) site = 'JP';
    else if (host.includes('amazon.ca')) site = 'CA';

    return {
      url: asin ? `${location.origin}/dp/${asin}` : location.href,
      asin,
      site,
      title,
      brand,
      imageUrl,
    };
  }

  const btn = document.createElement('button');
  btn.id = 'ip-workbench-amz-btn';
  btn.textContent = '🛡️ 加入工作台查侵权';
  Object.assign(btn.style, {
    position: 'fixed',
    right: '20px',
    bottom: '24px',
    zIndex: '2147483647',
    background: 'linear-gradient(135deg, #5b4df7, #4338ca)',
    color: '#ffffff',
    border: 'none',
    borderRadius: '999px',
    padding: '11px 18px',
    fontSize: '13px',
    fontWeight: '700',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Microsoft YaHei", sans-serif',
    boxShadow: '0 8px 24px rgba(91, 77, 247, 0.35)',
    cursor: 'pointer',
    transition: 'transform 0.15s ease',
  });

  btn.addEventListener('mouseenter', () => {
    btn.style.transform = 'translateY(-2px)';
  });
  btn.addEventListener('mouseleave', () => {
    btn.style.transform = 'translateY(0)';
  });

  btn.addEventListener('click', () => {
    const product = extractCurrentAmazonProduct();
    if (!product.imageUrl) {
      alert('未检测到商品主图，请等待页面加载完成后重试。');
      return;
    }

    const oldText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '⏳ 正在入库并检测...';

    chrome.runtime.sendMessage(
      {
        type: 'QUICK_ADD_FROM_AMAZON',
        payload: product,
      },
      (res) => {
        btn.disabled = false;
        if (chrome.runtime.lastError || !res || !res.ok) {
          btn.textContent = '❌ 失败（请确认工作台已启动）';
          setTimeout(() => {
            btn.textContent = oldText;
          }, 3000);
          return;
        }
        btn.textContent = '✅ 已送入工作台检测！';
        setTimeout(() => {
          btn.textContent = oldText;
        }, 2500);
      }
    );
  });

  document.body.appendChild(btn);
})();
