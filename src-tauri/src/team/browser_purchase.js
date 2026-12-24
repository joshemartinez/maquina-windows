// Purchase details are observed page data, never a model-generated product or price.
function mqPurchaseImage(raw) {
  if (typeof raw !== 'string' || raw.length > 2_800_000) return null;
  if (/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(raw)) return raw;
  try {
    const url = new URL(raw, location.href);
    if (url.protocol !== 'https:' || url.username || url.password || url.href.length > 4096) return null;
    url.hash = ''; return mqRedactText(url.href) === url.href ? url.href : null;
  } catch { return null; }
}

function mqPurchaseSummary() {
  const roots = mqRoots();
  const first = selector => { for (const root of roots) { const node = root.querySelector(selector); if (node) return node; } return null; };
  const meta = selector => first(selector)?.getAttribute('content') || null;
  const clean = (value, max = 240) => typeof value === 'string' || typeof value === 'number' ? Array.from(mqRedactText(String(value)).replace(/\s+/g, ' ').trim()).slice(0, max).join('') : '';
  const heading = clean(first('h1')?.innerText || '');
  const body = roots.map(mqVisibleText).join('\n');
  const normalized = text => clean(text, 60000).toLowerCase();
  const candidates = [];
  let remaining = 160;
  const visit = value => {
    if (!value || typeof value !== 'object' || remaining-- <= 0) return;
    if (Array.isArray(value)) { value.slice(0, 40).forEach(visit); return; }
    const types = Array.isArray(value['@type']) ? value['@type'] : [value['@type']];
    if (types.some(type => ['Product', 'Service', 'SoftwareApplication', 'Course'].includes(type))) candidates.push(value);
    for (const key of ['@graph', 'mainEntity', 'itemListElement', 'item', 'itemOffered', 'hasOfferCatalog']) visit(value[key]);
  };
  for (const root of roots) for (const node of root.querySelectorAll('script[type="application/ld+json"]')) {
    if (node.textContent.length > 250000) continue;
    try { visit(JSON.parse(node.textContent)); } catch {}
  }
  const product = candidates.find(item => normalized(item.name) && normalized(item.name) === normalized(heading))
    || candidates.find(item => { try { return new URL(item.url, location.href).href === location.href; } catch { return false; } })
    || (candidates.length === 1 ? candidates[0] : null);
  const types = product ? (Array.isArray(product['@type']) ? product['@type'] : [product['@type']]) : [];
  const kind = types.includes('Product') ? 'product' : product ? 'service' : 'order';
  const offers = Array.isArray(product?.offers) ? product.offers[0] : product?.offers;
  const specification = Array.isArray(offers?.priceSpecification) ? offers.priceSpecification[0] : offers?.priceSpecification;
  const title = clean(product?.name || heading || meta('meta[property="og:title"]') || document.title);
  let image = product?.image;
  if (Array.isArray(image)) image = image[0];
  if (image && typeof image === 'object') image = image.contentUrl || image.url;
  if (!image) image = meta('meta[property="og:image"],meta[name="twitter:image"]');
  if (!image && title) {
    const pictures = roots.flatMap(root => [...root.querySelectorAll('img')]);
    const match = pictures.find(img => img.alt && normalized(img.alt).includes(normalized(title)) && mqSeen(img));
    image = match?.currentSrc || match?.src || null;
  }
  const lines = body.split('\n').map(line => line.trim()).filter(Boolean);
  const money = /(?:[$€£¥]\s*\d[\d.,\s]*|\d[\d.,\s]*\s*(?:[$€£¥]|\b(?:USD|EUR|MXN|ARS|COP|CLP|GBP)\b))/i;
  let total = null;
  for (let i = 0; i < lines.length; i++) {
    if (!/^(?:total(?:\s+(?:del pedido|a pagar|due|amount))?|importe total|a pagar|order total|amount due|合计|总计)(?:\s*[:：\d$€£¥]|\s*$)/i.test(lines[i])) continue;
    const found = (lines[i] + ' ' + (lines[i + 1] || '')).match(money);
    if (found) total = clean(found[0], 100);
  }
  const monthly = /(?:al mes|mensual|\/\s*mes|per month|\/\s*month|monthly|每月)/i.test(body);
  const annual = /(?:al año|anual|\/\s*año|per year|\/\s*year|annually|yearly|每年)/i.test(body);
  const duration = specification?.billingDuration;
  const billing = duration === 'P1M' ? 'monthly' : duration === 'P1Y' ? 'annual' : monthly !== annual ? (monthly ? 'monthly' : 'annual') : null;
  const quantity = Number(first('input[name*="quantity" i],input[name*="cantidad" i]')?.value);
  const currency = clean(offers?.priceCurrency || specification?.priceCurrency || meta('[itemprop="priceCurrency"],meta[property="product:price:currency"]'), 3).toUpperCase();
  return {
    kind, title, imageUrl: mqPurchaseImage(image), pageUrl: location.href,
    price: clean(offers?.price ?? specification?.price ?? meta('[itemprop="price"],meta[property="product:price:amount"]'), 80) || null,
    currency: /^[A-Z]{3}$/.test(currency) ? currency : null, total,
    quantity: Number.isInteger(quantity) && quantity > 0 && quantity < 100000 ? quantity : null,
    billing, source: product ? 'structured' : 'visible',
  };
}
