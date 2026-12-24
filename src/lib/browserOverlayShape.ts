export interface BrowserPoint { x: number; y: number }

function radius(value: string, size: number): number {
  const number = Number.parseFloat(value) || 0;
  return Math.max(0, value.endsWith("%") ? number * size / 100 : number);
}

/** Border-box contour in viewport coordinates, including each CSS corner's
 * elliptical radius and transforms (notably the rotated square of a caret). */
export function browserOverlayContour(element: Element, style = getComputedStyle(element)): BrowserPoint[] {
  const box = element.getBoundingClientRect();
  let width = Number.parseFloat(style.width), height = Number.parseFloat(style.height);
  if (style.boxSizing !== "border-box") {
    width += [style.paddingLeft, style.paddingRight, style.borderLeftWidth, style.borderRightWidth].reduce((sum, v) => sum + (Number.parseFloat(v) || 0), 0);
    height += [style.paddingTop, style.paddingBottom, style.borderTopWidth, style.borderBottomWidth].reduce((sum, v) => sum + (Number.parseFloat(v) || 0), 0);
  }
  if (!(width > 0 && height > 0)) return [{ x: box.left, y: box.top }, { x: box.right, y: box.top }, { x: box.right, y: box.bottom }, { x: box.left, y: box.bottom }];

  let matrix = new DOMMatrix();
  for (let ancestor: Element | null = element; ancestor; ancestor = ancestor.parentElement) {
    const css = ancestor === element ? style : getComputedStyle(ancestor);
    let local = new DOMMatrix();
    // Tailwind uses the individual rotate/scale properties, which are separate
    // from computed transform. Translation is recovered from the actual bounds.
    const rotation = css.rotate.match(/(-?[\d.]+)(deg|grad|rad|turn)/);
    if (rotation) {
      const angle = Number(rotation[1]) * ({ deg: 1, grad: .9, rad: 180 / Math.PI, turn: 360 }[rotation[2]] ?? 1);
      local = local.rotate(angle);
    }
    if (css.scale !== "none") {
      const factors = css.scale.split(/\s+/).map(Number);
      if (factors.every(Number.isFinite)) local = local.scale(factors[0], factors[1] ?? factors[0]);
    }
    if (css.transform !== "none") local = local.multiply(new DOMMatrix(css.transform));
    matrix = local.multiply(matrix);
  }
  const transform = (x: number, y: number) => ({ x: matrix.a * x + matrix.c * y, y: matrix.b * x + matrix.d * y });
  const corners = [transform(0, 0), transform(width, 0), transform(width, height), transform(0, height)];
  const minX = Math.min(...corners.map(p => p.x)), minY = Math.min(...corners.map(p => p.y));
  const spanX = Math.max(...corners.map(p => p.x)) - minX, spanY = Math.max(...corners.map(p => p.y)) - minY;
  const project = (x: number, y: number) => {
    const p = transform(x, y);
    return { x: box.left + (p.x - minX) * box.width / spanX, y: box.top + (p.y - minY) * box.height / spanY };
  };
  if (!spanX || !spanY) return [];

  const radii = [style.borderTopLeftRadius, style.borderTopRightRadius, style.borderBottomRightRadius, style.borderBottomLeftRadius].map(value => {
    const [rx, ry = rx] = value.split(/\s+/);
    return { x: radius(rx, width), y: radius(ry, height) };
  });
  const [tl, tr, br, bl] = radii;
  // CSS scales all radii together when adjacent corners exceed an edge.
  const factor = Math.min(1, width / (tl.x + tr.x), width / (bl.x + br.x), height / (tl.y + bl.y), height / (tr.y + br.y));
  radii.forEach(r => { r.x *= factor; r.y *= factor; });
  const points: BrowserPoint[] = [];
  for (const [index, r] of radii.entries()) {
    const right = index === 1 || index === 2, bottom = index >= 2;
    if (!r.x || !r.y) { points.push(project(right ? width : 0, bottom ? height : 0)); continue; }
    const cx = right ? width - r.x : r.x, cy = bottom ? height - r.y : r.y;
    const start = [Math.PI, Math.PI * 1.5, 0, Math.PI * .5][index];
    const steps = Math.max(4, Math.min(64, Math.ceil(Math.sqrt(Math.max(r.x, r.y)) * 3)));
    for (let step = 0; step <= steps; step++) {
      const angle = start + Math.PI * .5 * step / steps;
      points.push(project(cx + Math.cos(angle) * r.x, cy + Math.sin(angle) * r.y));
    }
  }
  return points;
}

function transparent(color: string): boolean {
  return color === "transparent" || /(?:,\s*0|\/\s*0(?:%?))\s*\)$/.test(color);
}

export function hasOverlaySurface(element: Element, style: CSSStyleDeclaration): boolean {
  return !transparent(style.backgroundColor) || style.backgroundImage !== "none" ||
    ["Top", "Right", "Bottom", "Left"].some(side => {
      const edge = side.toLowerCase();
      return Number.parseFloat(style.getPropertyValue(`border-${edge}-width`)) > 0 && !transparent(style.getPropertyValue(`border-${edge}-color`));
    }) || element.matches('button, input, textarea, select, a[href], [role="button"], img, svg, canvas, video, iframe') ||
    [...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && Boolean(node.textContent?.trim()));
}
