/* DespacheFull — boas-vindas animada do motoboy.
   Só apresentação: o app carrega por baixo normalmente; a tela some sozinha ou com um toque. */
(function(){
  const DURATION_MS = 4600;
  const REDUCED_DURATION_MS = 2600;
  const STORAGE_PREFIX = "df-courier-welcome:";

  const MOTO_SVG = `
<svg viewBox="0 0 220 130" aria-hidden="true" focusable="false">
  <defs>
    <linearGradient id="cwBeamGrad" x1="0" x2="1" y1="0" y2="0">
      <stop offset="0" stop-color="#ffe6a3" stop-opacity=".85"/>
      <stop offset="1" stop-color="#ffe6a3" stop-opacity="0"/>
    </linearGradient>
  </defs>
  <ellipse cx="112" cy="124" rx="92" ry="5" fill="#000" opacity=".35"/>
  <polygon class="cw-beam" points="186,66 260,48 260,92" fill="url(#cwBeamGrad)"/>
  <g>
    <circle class="cw-puff" cx="14" cy="98" r="7" fill="#9aa6b2"/>
    <circle class="cw-puff" cx="14" cy="98" r="6" fill="#9aa6b2"/>
    <circle class="cw-puff" cx="14" cy="98" r="5" fill="#9aa6b2"/>
  </g>
  <!-- baú de entrega -->
  <rect x="20" y="34" width="44" height="38" rx="6" fill="#f22945"/>
  <rect x="20" y="34" width="44" height="9" rx="4" fill="#c81d38"/>
  <rect x="34" y="52" width="16" height="4" rx="2" fill="#ffd1d8" opacity=".85"/>
  <!-- escapamento -->
  <rect x="18" y="92" width="38" height="7" rx="3.5" fill="#6b7785"/>
  <!-- corpo da moto -->
  <path d="M30 96 Q30 74 56 72 L118 72 Q132 72 140 82 L150 96 Z" fill="#d6dee8"/>
  <path d="M118 72 L150 46 L162 46 L168 58 Q176 72 178 92 L150 96 Z" fill="#e6edf5"/>
  <path d="M40 86 L146 86" stroke="#f22945" stroke-width="5" stroke-linecap="round"/>
  <rect x="62" y="62" width="58" height="11" rx="5.5" fill="#1f2937"/>
  <!-- garfo, guidão e farol -->
  <path d="M160 52 L176 104" stroke="#8a96a4" stroke-width="6" stroke-linecap="round"/>
  <path d="M146 40 L166 36" stroke="#111827" stroke-width="6" stroke-linecap="round"/>
  <circle cx="182" cy="68" r="7" fill="#ffd166"/>
  <circle cx="182" cy="68" r="3.5" fill="#fff6d6"/>
  <!-- piloto -->
  <path d="M84 64 L112 64 L128 92 L118 96 L104 74 L86 74 Z" fill="#1e3a5f"/>
  <path d="M120 92 L134 92 L134 100 L118 100 Z" fill="#111827"/>
  <path d="M80 66 Q82 34 108 28 L122 34 Q110 44 104 66 Z" fill="#26476f"/>
  <path d="M110 36 Q132 38 150 40" stroke="#26476f" stroke-width="9" stroke-linecap="round" fill="none"/>
  <circle cx="151" cy="40" r="5" fill="#111827"/>
  <circle cx="110" cy="18" r="15" fill="#f22945"/>
  <path d="M112 12 Q126 12 125 22 L113 24 Z" fill="#1f2937"/>
  <path d="M96 20 Q100 6 114 4" stroke="#ffffff" stroke-opacity=".35" stroke-width="3" fill="none" stroke-linecap="round"/>
  <!-- rodas -->
  <g class="cw-wheel">
    <circle cx="52" cy="104" r="20" fill="#0f141b" stroke="#2b3440" stroke-width="4"/>
    <circle cx="52" cy="104" r="9" fill="#9aa6b2"/>
    <path d="M52 87 L52 121 M35 104 L69 104" stroke="#5c6774" stroke-width="3"/>
  </g>
  <g class="cw-wheel">
    <circle cx="176" cy="104" r="20" fill="#0f141b" stroke="#2b3440" stroke-width="4"/>
    <circle cx="176" cy="104" r="9" fill="#9aa6b2"/>
    <path d="M176 87 L176 121 M159 104 L193 104" stroke="#5c6774" stroke-width="3"/>
  </g>
</svg>`;

  function firstName(name){
    const clean = String(name || "").trim().replace(/\s+/g, " ");
    return clean ? clean.split(" ")[0] : "";
  }

  function prefersReducedMotion(){
    try { return window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch { return false; }
  }

  function storageKey(userId){ return STORAGE_PREFIX + String(userId ?? "anon"); }

  function alreadyShownToday(userId, today){
    try { return localStorage.getItem(storageKey(userId)) === today; } catch { return false; }
  }

  function markShown(userId, today){
    try { localStorage.setItem(storageKey(userId), today); } catch {}
  }

  // Decide se aparece: sempre depois do login pelo formulário;
  // ao reabrir o app com a sessão salva, só a primeira vez no dia.
  function shouldShowCourierWelcome({ userId, today, fromLogin }){
    if (fromLogin) return true;
    return !alreadyShownToday(userId, today);
  }

  function showCourierWelcome(user, options = {}){
    if (!user || !document.body) return null;
    if (document.getElementById("courierWelcome")) return null;
    const today = options.today || "";
    if (!shouldShowCourierWelcome({ userId: user.id, today, fromLogin: !!options.fromLogin })) return null;
    markShown(user.id, today);

    const name = firstName(user.name);
    const overlay = document.createElement("div");
    overlay.id = "courierWelcome";
    overlay.className = "courier-welcome";
    overlay.setAttribute("role", "status");
    overlay.setAttribute("aria-live", "polite");
    overlay.innerHTML = `
      <div class="cw-glow"></div>
      <div class="cw-streaks" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></div>
      <div class="cw-text">
        <span class="cw-line cw-hello">Olá<span class="cw-comma"></span><span class="cw-name"></span>.</span>
        <span class="cw-line cw-sub">Seja bem-vindo(a)</span>
      </div>
      <div class="cw-road" aria-hidden="true"></div>
      <div class="cw-moto" aria-hidden="true">${MOTO_SVG}</div>
      <div class="cw-skip">Toque para pular</div>`;
    // O nome entra como texto puro, nunca como HTML.
    if (name) {
      overlay.querySelector(".cw-comma").textContent = ", ";
      overlay.querySelector(".cw-name").textContent = name;
    }

    let closed = false;
    let timer = null;
    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      overlay.classList.add("cw-leaving");
      setTimeout(() => overlay.remove(), 480);
    };
    overlay.addEventListener("click", close);
    overlay.addEventListener("keydown", close);
    timer = setTimeout(close, prefersReducedMotion() ? REDUCED_DURATION_MS : DURATION_MS);
    document.body.appendChild(overlay);
    return { close };
  }

  window.showCourierWelcome = showCourierWelcome;
  window.__courierWelcome = { firstName, shouldShowCourierWelcome };
})();
