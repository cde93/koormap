// pen-tips.js — naam van een knop tonen als de pen erboven zweeft.
// De werkbalken bestaan uit iconen; op een tablet bestaat er geen muisaanwijzer met tooltip.
// Eén gedeeld element, alleen actief bij een zwevende pen; kost verder niets.

const DELAY = 350;

export function initPenTips() {
  if (typeof window === 'undefined' || !window.PointerEvent) return;
  let tip = null;
  let target = null;
  let timer = 0;

  function hide() {
    clearTimeout(timer);
    timer = 0;
    target = null;
    if (tip) tip.hidden = true;
  }

  function show() {
    timer = 0;
    const b = target;
    if (!b || !b.isConnected) return;
    const text = (b.getAttribute('title') || b.getAttribute('aria-label') || '').trim();
    if (!text) return;
    if (!tip) {
      tip = document.createElement('div');
      tip.className = 'pen-tip';
      tip.setAttribute('aria-hidden', 'true');
      document.body.appendChild(tip);
    }
    tip.textContent = text;
    tip.hidden = false;
    const r = b.getBoundingClientRect();
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    const vw = document.documentElement.clientWidth;
    const left = Math.max(6, Math.min(vw - w - 6, r.left + r.width / 2 - w / 2));
    // boven de knop, of eronder als daar geen plek is
    const top = r.top - h - 8 >= 6 ? r.top - h - 8 : r.bottom + 8;
    tip.style.left = left + 'px';
    tip.style.top = top + 'px';
  }

  window.addEventListener('pointerover', (e) => {
    if (e.pointerType !== 'pen' || e.pressure > 0) return;
    const b = e.target && e.target.closest ? e.target.closest('button, [role="button"]') : null;
    if (b === target) return;
    hide();
    if (!b || b.disabled) return;
    target = b;
    timer = setTimeout(show, DELAY);
  }, true);
  window.addEventListener('pointerout', (e) => {
    if (e.pointerType !== 'pen' || !target) return;
    const to = e.relatedTarget;
    if (to && target.contains(to)) return;
    hide();
  }, true);
  window.addEventListener('pointerdown', hide, true);
  window.addEventListener('scroll', hide, true);
}
