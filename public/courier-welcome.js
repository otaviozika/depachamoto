/* DespacheFull — boas-vindas animada do motoboy.
   Cena vetorial (ilustração da moto feita no Figma) animada quadro a quadro.
   Só apresentação: o app carrega por baixo normalmente; a tela some sozinha ou com um toque. */
(function(){
  const DURATION_S = 5.4;
  const REDUCED_DURATION_MS = 2600;
  const STORAGE_PREFIX = "df-courier-welcome:";
  const H = 1000;          // altura fixa da cena; a largura acompanha a tela
  const GROUND_Y = 800;    // linha do asfalto
  const MOTO_W = 841;      // largura útil da ilustração (x 177..1018)
  const WHEEL_R = 104;     // raio das rodas na ilustração
  const FONT = "Inter,system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif";

  // Moto vetorial exportada do Figma (arquivo "DespacheFull - boas-vindas motoboy").
  const MOTO_ART = `<defs><linearGradient id="cwm0" x1="334" y1="579" x2="334" y2="625" gradientUnits="userSpaceOnUse"><stop stop-color="#F5F8FA"/><stop offset="0.5" stop-color="#C7D0D8"/><stop offset="1" stop-color="#8795A1"/></linearGradient><linearGradient id="cwm1" x1="547" y1="380" x2="547" y2="477" gradientUnits="userSpaceOnUse"><stop stop-color="#F5F8FA"/><stop offset="0.5" stop-color="#C7D0D8"/><stop offset="1" stop-color="#8795A1"/></linearGradient><radialGradient id="cwm2" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(903 388) scale(58 64)"><stop stop-color="#FFE8A4" stop-opacity="0.7"/><stop offset="1" stop-color="#FFD071" stop-opacity="0"/></radialGradient><linearGradient id="cwm3" x1="852" y1="359.9" x2="852" y2="417" gradientUnits="userSpaceOnUse"><stop stop-color="#F5F8FA"/><stop offset="0.5" stop-color="#C7D0D8"/><stop offset="1" stop-color="#8795A1"/></linearGradient><linearGradient id="cwm4" x1="584.9" y1="150.7" x2="650.9" y2="265" gradientUnits="userSpaceOnUse"><stop stop-color="#FF5B5D"/><stop offset="0.6" stop-color="#E93643"/><stop offset="1" stop-color="#B91E35"/></linearGradient></defs><g id="cw-wr"><path d="M352 679C409.4 679 456 632.4 456 575C456 517.6 409.4 471 352 471C294.6 471 248 517.6 248 575C248 632.4 294.6 679 352 679Z" fill="#212A35" stroke-width="3" stroke="#151D28"/><path d="M352 660C398.9 660 437 621.9 437 575C437 528.1 398.9 490 352 490C305.1 490 267 528.1 267 575C267 621.9 305.1 660 352 660Z" fill="#36414D"/><path d="M352 650C393.4 650 427 616.4 427 575C427 533.6 393.4 500 352 500C310.6 500 277 533.6 277 575C277 616.4 310.6 650 352 650Z" fill="#202A35" stroke-width="8" stroke="#BDC9D2"/><path d="M352 501V649M278 575H426M300 523L404 627M300 627L404 523M324 507L380 643M284 547L420 603M284 603L420 547M324 643L380 507" stroke-width="4" stroke="#92A2AF"/><path d="M352 601C366.4 601 378 589.4 378 575C378 560.6 366.4 549 352 549C337.6 549 326 560.6 326 575C326 589.4 337.6 601 352 601Z" fill="#8896A3" stroke-width="3" stroke="#D4DCE2"/><path d="M352 587C358.6 587 364 581.6 364 575C364 568.4 358.6 563 352 563C345.4 563 340 568.4 340 575C340 581.6 345.4 587 352 587Z" fill="#283441"/></g><g id="cw-wf"><path d="M914 679C971.4 679 1018 632.4 1018 575C1018 517.6 971.4 471 914 471C856.6 471 810 517.6 810 575C810 632.4 856.6 679 914 679Z" fill="#212A35" stroke-width="3" stroke="#151D28"/><path d="M914 660C960.9 660 999 621.9 999 575C999 528.1 960.9 490 914 490C867.1 490 829 528.1 829 575C829 621.9 867.1 660 914 660Z" fill="#36414D"/><path d="M914 650C955.4 650 989 616.4 989 575C989 533.6 955.4 500 914 500C872.6 500 839 533.6 839 575C839 616.4 872.6 650 914 650Z" fill="#202A35" stroke-width="8" stroke="#BDC9D2"/><path d="M914 501V649M840 575H988M862 523L966 627M862 627L966 523M886 507L942 643M846 547L982 603M846 603L982 547M886 643L942 507" stroke-width="4" stroke="#92A2AF"/><path d="M914 617C937.2 617 956 598.2 956 575C956 551.8 937.2 533 914 533C890.8 533 872 551.8 872 575C872 598.2 890.8 617 914 617Z" fill="#657583" stroke-width="4" stroke="#C3CDD4"/><path d="M914 600C927.8 600 939 588.8 939 575C939 561.2 927.8 550 914 550C900.2 550 889 561.2 889 575C889 588.8 900.2 600 914 600Z" fill="#25313E" stroke-width="4" stroke="#9EADB8"/><path d="M911 542H917M943 562L945 568M933 600L928 603M895 603L890 600M883 568L885 562" stroke-width="6" stroke-linecap="round" stroke="#273542"/><path d="M914 585C919.5 585 924 580.5 924 575C924 569.5 919.5 565 914 565C908.5 565 904 569.5 904 575C904 580.5 908.5 585 914 585Z" fill="#D5DFE6" stroke-width="3" stroke="#788A98"/></g><g id="cw-body"><path d="M264 550C267.4 538.1 273.1 527 280.8 517.4C288.5 507.8 298.1 499.8 309 494" stroke-width="4" stroke-linecap="round" stroke="#4A5560"/><path d="M826 550C829.4 538.1 835.1 527 842.8 517.4C850.5 507.8 860.1 499.8 871 494" stroke-width="4" stroke-linecap="round" stroke="#4A5560"/><path d="M205 433H475L508 461M267 435L326 476M390 435L420 469" stroke-width="10" stroke-linejoin="round" stroke="#455363"/><path d="M248 452L283 444L316 484L287 493L248 452Z" fill="#1C2835"/><path d="M243 450H275L279 467H247L243 450Z" fill="#F35054" stroke-width="3" stroke="#9C2639"/><path d="M613 588L754 537L695 456L506 465L355 567L613 588ZM506 465L613 588" stroke-width="17" stroke-linecap="round" stroke-linejoin="round" stroke="#263441"/><path d="M452 471L405 559" stroke-width="7" stroke-linecap="round" stroke="#A9B7C2"/><path d="M444 480L429 479L440 492L422 491L434 504H415L427 517H408L420 530H402" stroke-width="7" stroke-linejoin="round" stroke="#E0E6EB"/><path d="M353 563L566 550L580 572L355 588L338 580L353 563Z" fill="#72828F" stroke-width="3" stroke-linejoin="round" stroke="#364553"/><path d="M367 572L545 563" stroke-width="4" stroke="#C4D0D8"/><path d="M352 585C357.5 585 362 580.5 362 575C362 569.5 357.5 565 352 565C346.5 565 342 569.5 342 575C342 580.5 346.5 585 352 585Z" fill="#E0E7EB" stroke-width="4" stroke="#4A5966"/><path d="M548 467L662 465L710 507L690 574L638 603L549 578L524 527L548 467Z" fill="#263340" stroke-width="4" stroke-linejoin="round" stroke="#172330"/><path d="M579 465L649 464L679 520L603 535L579 465Z" fill="#798994" stroke-width="4" stroke-linejoin="round" stroke="#3B4B59"/><path d="M586 480H651M591 492H657M597 505H663M603 517H668" stroke-width="5" stroke-linecap="round" stroke="#CBD5DC"/><path d="M586 587C604.8 587 620 571.8 620 553C620 534.2 604.8 519 586 519C567.2 519 552 534.2 552 553C552 571.8 567.2 587 586 587Z" fill="#576976" stroke-width="4" stroke="#ACBAC4"/><path d="M586 574C597.6 574 607 564.6 607 553C607 541.4 597.6 532 586 532C574.4 532 565 541.4 565 553C565 564.6 574.4 574 586 574Z" fill="#7D8F9C"/><path d="M637 536H677L683 566L662 581H634L637 536Z" fill="#435563" stroke-width="3" stroke="#8B9DA9"/><path d="M552 546C554.2 546 556 544.2 556 542C556 539.8 554.2 538 552 538C549.8 538 548 539.8 548 542C548 544.2 549.8 546 552 546Z" fill="#D7E0E5"/><path d="M607 582C609.2 582 611 580.2 611 578C611 575.8 609.2 574 607 574C604.8 574 603 575.8 603 578C603 580.2 604.8 582 607 582Z" fill="#D7E0E5"/><path d="M694 505C745 542 728 598 681 606L494 608" stroke-width="18" stroke-linecap="round" stroke="#5F707E"/><path d="M697 507C736 541 722 589 684 596L494 599" stroke-width="9" stroke-linecap="round" stroke="#D6E0E6"/><path d="M349 584L500 579L537 604L506 625L350 611L334 602L349 584Z" fill="url(#cwm0)" stroke-width="3" stroke-linejoin="round" stroke="#536574"/><path d="M349 585L364 587V611H350L334 602L349 585Z" fill="#263746"/><path d="M378 590L491 588L514 602" stroke-width="5" stroke-linecap="round" stroke="#F3F7FA"/><path d="M384 610L496 617" stroke-width="4" stroke="#8B9BA7"/><path d="M274 461C340 446 410 438 477 442L545 462L520 505L446 512L404 478L289 480L274 461Z" fill="#B6C3CD" stroke-width="3" stroke-linejoin="round" stroke="#425261"/><path d="M413 477L524 472L509 496L451 502L413 477Z" fill="#748694"/><path d="M435 484L506 481L497 490L447 494L435 484Z" fill="#1B2835"/><path d="M383 433L530 429C560 429 584 442 595 454L580 465L425 458L383 448V433Z" fill="#202D3B"/><path d="M405 439L516 437C541 437 558 441 573 449" stroke-width="4" stroke-linecap="round" stroke="#52606C"/><path d="M547 443C564 410 596 383 635 380L706 384C737 387 763 408 782 437L750 461L605 477L560 466L547 443Z" fill="url(#cwm1)" stroke-width="3" stroke="#40515F"/><path d="M574 431C595 401 619 393 645 393L700 397C720 398 737 408 745 419C695 404 624 407 574 431Z" fill="#E9EFF3"/><path d="M574 455C630 462 706 447 766 430L781 437L750 461L605 477L574 455Z" fill="#8C9DA9"/><path d="M642 382L677 383L683 390L643 389L642 382Z" fill="#576977"/><path d="M808 524C834 478 883 462 927 470C963 476 988 494 1004 520L987 526C967 505 944 493 914 491C874 488 848 501 825 530L808 524Z" fill="#BECBD4" stroke-width="3" stroke="#485B69"/><path d="M832 508C871 471 932 473 972 503" stroke-width="5" stroke-linecap="round" stroke="#EEF3F6"/><path d="M804 409L899 566" stroke-width="17" stroke-linecap="round" stroke="#324452"/><path d="M812 409L914 575" stroke-width="12" stroke-linecap="round" stroke="#B9C7D1"/><path d="M817 414L870 500" stroke-width="4" stroke-linecap="round" stroke="#F0F5F7"/><path d="M873 508L914 575" stroke-width="19" stroke-linecap="round" stroke="#7C909F"/><path d="M877 509L912 565" stroke-width="5" stroke-linecap="round" stroke="#D7E1E7"/><path d="M886 535L903 534L916 553L902 561L889 551L886 535Z" fill="#425563"/><path d="M806 414L780 367L805 351L829 352" stroke-width="9" stroke-linecap="round" stroke-linejoin="round" stroke="#3E505F"/><path d="M797 352H826" stroke-width="12" stroke-linecap="round" stroke="#1D2B39"/><path d="M806 341L814 312L803 294" stroke-width="5" stroke-linecap="round" stroke="#899BA8"/><path d="M769 278C782 273 800 276 807 284L804 297C790 300 776 294 769 289V278Z" fill="#1F2D3A" stroke-width="3" stroke="#526574"/><path d="M775 281C785 278 796 280 801 285L800 291C790 292 781 288 775 285V281Z" fill="#889EAD"/><path d="M823 358C857 391 818 429 799 453" stroke-width="3" stroke="#1E2D3B"/><path d="M903 452C935 452 961 423.3 961 388C961 352.7 935 324 903 324C871 324 845 352.7 845 388C845 423.3 871 452 903 452Z" fill="url(#cwm2)"/><path d="M826 366L861 360L882 373L883 402L859 416L834 407L826 366Z" fill="#354754" stroke-width="3" stroke="#243442"/><path d="M859 360C874 359 886 369 888 386C890 401 882 414 867 417L856 409L852 369L859 360Z" fill="url(#cwm3)" stroke-width="3" stroke="#637887"/><path d="M867 369C876 371 880 379 881 387C882 398 877 405 869 408C864 396 863 382 867 369Z" fill="#FFD684" stroke-width="3" stroke="#FFF0C2"/><path d="M871 378L874 393" stroke-width="4" stroke-linecap="round" stroke="#FFF6DB"/><path d="M820 419L839 416L846 425L841 434L824 435L820 419Z" fill="#F8AD53" stroke-width="3" stroke="#586B79"/><path d="M495 389C526 383 556 397 576 416L650 442C668 449 676 463 670 482L641 536L607 529L626 479L543 464C509 466 481 454 478 434L495 389Z" fill="#243347" stroke-width="3" stroke-linejoin="round" stroke="#172638"/><path d="M512 412C533 411 547 427 569 435L641 456C653 460 655 467 650 480L630 516L620 514L637 473L559 452C534 450 518 439 512 412Z" fill="#35465B"/><path d="M608 524L643 530L644 549L678 558C689 561 694 568 692 576L627 578L601 566L608 524Z" fill="#18283B"/><path d="M604 557L627 567H688L693 576L627 581L600 568L604 557Z" fill="#405164"/><path d="M635 584H683" stroke-width="5" stroke-linecap="round" stroke="#73838F"/><path d="M592 265C564 269 548 291 529 325C508 356 487 378 482 412C505 429 541 431 567 418L589 378L621 337C636 316 642 288 621 276L592 265Z" fill="#1D2D43" stroke-width="3" stroke="#152438"/><path d="M581 281C560 302 550 325 533 351C519 372 508 388 504 408L487 409C496 378 514 356 529 331C545 303 559 282 581 281Z" fill="#30435B"/><path d="M575 341L603 324L589 377L565 418L539 421C551 398 565 371 575 341Z" fill="#142437"/><path d="M512 399L534 404M544 367L558 346" stroke-width="4" stroke-linecap="round" stroke="#42566C"/><path d="M583 273L595 256L626 268L632 285L615 296L583 273Z" fill="#152336"/><path d="M613 285C628 288 635 303 642 321L662 350L735 341L748 361L662 379C649 381 640 376 632 366L595 320C583 304 593 284 613 285Z" fill="#24364D" stroke-width="3" stroke-linejoin="round" stroke="#17273A"/><path d="M612 293C625 297 625 310 635 327L656 359L730 351L732 357L657 368C651 369 647 365 642 359L604 309C600 302 603 295 612 293Z" fill="#3B4F67"/><path d="M730 340L746 338L757 359L742 365L730 340Z" fill="#142438"/><path d="M746 341L764 334C772 332 779 336 784 342L800 346V357L777 359L766 354L756 360L746 341Z" fill="#263649" stroke-width="3" stroke="#172638"/><path d="M771 341L780 349L790 350" stroke-width="3" stroke-linecap="round" stroke="#526175"/><path d="M588 229C574 208 581 176 601 158C621 140 657 140 680 154C701 167 715 188 717 213L706 227L714 247L695 273L653 279L620 265L588 229Z" fill="#D92D40" stroke-width="3" stroke="#9C2036"/><path d="M589 226C579 204 588 175 610 160C632 146 658 149 678 161C695 171 703 183 709 200L673 205L629 226L619 253L589 226Z" fill="url(#cwm4)"/><path d="M631 192C659 184 691 188 710 199L716 213L701 234L651 232L628 215L631 192Z" fill="#111F2E" stroke-width="3" stroke="#7F2336"/><path d="M639 197C663 192 687 195 706 202L701 211L645 208L639 197Z" fill="#253C50"/><path d="M649 198C669 196 687 199 696 203" stroke-width="3" stroke-linecap="round" stroke="#617B8C"/><path d="M632 222L653 238L701 239L708 248L690 265L654 270L626 253L632 222Z" fill="#EE3E4B"/><path d="M660 254L692 249L688 257L664 262L660 254Z" fill="#942239"/><path d="M598 184C608 162 635 156 653 161" stroke-width="6" stroke-linecap="round" stroke="#FF9290"/><path d="M601 235L619 251" stroke-width="4" stroke-linecap="round" stroke="#FF6D70"/><path d="M631 223C634.9 223 638 219.9 638 216C638 212.1 634.9 209 631 209C627.1 209 624 212.1 624 216C624 219.9 627.1 223 631 223Z" fill="#C02A3B" stroke-width="2" stroke="#FF7476"/><path d="M640 272L653 279L683 275L680 283L653 287L637 280L640 272Z" fill="#18283A"/><path d="M184 251H367L393 270V420L372 434H187L177 422V263L184 251Z" fill="#B52338" stroke-width="3" stroke-linejoin="round" stroke="#922239"/><path d="M187 270H371V423H187V270Z" fill="#E43946"/><path d="M371 270H392V418L371 433V270Z" fill="#C62B3E"/><path d="M184 251H367L391 269H178V263L184 251Z" fill="#F25057"/><path d="M197 285V409H215" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" stroke="#FF7779"/><path d="M218 392H371V423H218V392Z" fill="#CE2A3C"/><path d="M180 278H390" stroke-width="3" stroke="#AA2338"/><path d="M213 424H232V438H213V424ZM340 424H359V438H340V424Z" fill="#273647"/><path d="M338 400H358V408H338V400Z" fill="#FF8A82"/></g>`;

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const seg = (t, a, b) => clamp((t - a) / (b - a), 0, 1);
  const outExpo = (u) => (u >= 1 ? 1 : 1 - Math.pow(2, -10 * u));
  const inCubic = (u) => u * u * u;
  const outCubic = (u) => 1 - Math.pow(1 - u, 3);
  const r1 = (n) => Math.round(n * 10) / 10;

  function rng(seed){
    let s = seed >>> 0;
    return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  }

  function firstName(name){
    const clean = String(name || "").trim().replace(/\s+/g, " ");
    return clean ? clean.split(" ")[0] : "";
  }

  // Medidas da cena para uma tela de proporção W x 1000.
  function layout(W, nameLength){
    const w = clamp(Math.round(W), 420, 2400);
    const s = Math.min(0.5, (w * 0.86) / MOTO_W);
    const len1 = nameLength ? 6 + nameLength : 4; // "Olá, " + nome + "."
    const fs1 = Math.round(Math.min(124, (w * 0.9) / (len1 * 0.6)));
    const fs2 = Math.round(Math.min(fs1 * 0.52, 64, (w * 0.86) / (17 * 0.52)));
    const y1 = 405;
    return { W: w, s, fs1, fs2, cx: w / 2, y1, y2: y1 + Math.round(fs2 * 1.45), yLabel: y1 - Math.round(fs1 * 1.02) };
  }

  function skyline(W, seed, minH, maxH, color, windows){
    const rand = rng(seed);
    let x = -260, blocks = "", lit = "", beacons = "";
    while (x < W + 520) {
      const bw = 46 + rand() * 110, bh = minH + rand() * (maxH - minH), top = GROUND_Y - bh;
      blocks += `M${r1(x)} ${GROUND_Y}V${r1(top)}h${r1(bw)}V${GROUND_Y}z`;
      if (windows) {
        for (let wy = top + 16; wy < GROUND_Y - 22; wy += 24) {
          for (let wx = x + 9; wx < x + bw - 12; wx += 17) {
            if (rand() < 0.2) lit += `M${r1(wx)} ${r1(wy)}h6v9h-6z`;
          }
        }
        if (rand() < 0.28) beacons += `<circle cx="${r1(x + bw / 2)}" cy="${r1(top - 6)}" r="3.2"/>`;
      }
      x += bw + 4 + rand() * 18;
    }
    return `<path d="${blocks}" fill="${color}"/>` +
      (lit ? `<path d="${lit}" fill="#ffcf7a" opacity=".55"/>` : "") +
      (beacons ? `<g fill="#f22945" opacity=".9">${beacons}</g>` : "");
  }

  function stars(W){
    const rand = rng(7);
    let d = "";
    for (let i = 0; i < Math.round(W / 14); i++) {
      const x = rand() * W, y = rand() * 560, r = 0.7 + rand() * 1.5;
      d += `<circle cx="${r1(x)}" cy="${r1(y)}" r="${r1(r)}" opacity="${r1(0.25 + rand() * 0.6)}"/>`;
    }
    return `<g fill="#dfe8ff">${d}</g>`;
  }

  // Monta o SVG da cena. O nome NÃO entra aqui: é posto depois como texto puro.
  function sceneMarkup(L){
    const { W, cx, fs1, fs2, y1, y2, yLabel } = L;
    let lane = "";
    for (let x = -140; x < W + 280; x += 130) lane += `M${x} 893h70v8h-70z`;
    let lines = "";
    const rand = rng(21);
    for (let i = 0; i < 9; i++) {
      const y = 600 + rand() * 260, x = rand() * W * 2, len = 120 + rand() * 260;
      lines += `M${r1(x)} ${r1(y)}h${r1(len)}v${r1(1.2 + rand() * 1.6)}h-${r1(len)}z`;
    }
    const hello = `Olá<tspan class="cw-comma"></tspan><tspan class="cw-name" fill="url(#cwg-name)"></tspan>.`;
    return `<svg class="cw-scene" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid slice" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">
<defs>
<linearGradient id="cwg-sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#03050a"/><stop offset=".55" stop-color="#0a1320"/><stop offset=".8" stop-color="#16233a"/><stop offset="1" stop-color="#1d1a2c"/></linearGradient>
<radialGradient id="cwg-glow"><stop offset="0" stop-color="#f22945" stop-opacity=".5"/><stop offset=".45" stop-color="#f22945" stop-opacity=".16"/><stop offset="1" stop-color="#f22945" stop-opacity="0"/></radialGradient>
<radialGradient id="cwg-amb"><stop offset="0" stop-color="#ff9d3c" stop-opacity=".42"/><stop offset="1" stop-color="#ff9d3c" stop-opacity="0"/></radialGradient>
<linearGradient id="cwg-road" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#141d2a"/><stop offset="1" stop-color="#05080c"/></linearGradient>
<linearGradient id="cwg-beam" gradientUnits="userSpaceOnUse" x1="880" y1="0" x2="1760" y2="0"><stop offset="0" stop-color="#ffe3a0" stop-opacity=".55"/><stop offset="1" stop-color="#ffe3a0" stop-opacity="0"/></linearGradient>
<radialGradient id="cwg-pool"><stop offset="0" stop-color="#ffd98a" stop-opacity=".42"/><stop offset="1" stop-color="#ffd98a" stop-opacity="0"/></radialGradient>
<linearGradient id="cwg-trail" gradientUnits="userSpaceOnUse" x1="-900" y1="0" x2="250" y2="0"><stop offset="0" stop-color="#ff3b4f" stop-opacity="0"/><stop offset=".7" stop-color="#ff3b4f" stop-opacity=".3"/><stop offset="1" stop-color="#ff6a6a" stop-opacity=".8"/></linearGradient>
<linearGradient id="cwg-trail2" gradientUnits="userSpaceOnUse" x1="-700" y1="0" x2="340" y2="0"><stop offset="0" stop-color="#ffb648" stop-opacity="0"/><stop offset="1" stop-color="#ffb648" stop-opacity=".55"/></linearGradient>
<linearGradient id="cwg-name" gradientUnits="userSpaceOnUse" x1="${r1(cx - fs1 * 2)}" y1="0" x2="${r1(cx + fs1 * 4)}" y2="0"><stop offset="0" stop-color="#ff3550"/><stop offset=".5" stop-color="#ff7a3d"/><stop offset="1" stop-color="#ffc54d"/></linearGradient>
<linearGradient id="cwg-shine" gradientUnits="userSpaceOnUse" x1="-160" y1="0" x2="160" y2="0"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".5" stop-color="#fff" stop-opacity=".9"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>
<radialGradient id="cwg-vig" cx=".5" cy=".45" r=".75"><stop offset=".55" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".7"/></radialGradient>
</defs>
<g id="cw-root" opacity="0">
<rect width="${W}" height="${H}" fill="url(#cwg-sky)"/>
${stars(W)}
<ellipse cx="${r1(cx)}" cy="790" rx="${r1(W * 0.75)}" ry="230" fill="url(#cwg-amb)"/>
<g id="cw-far">${skyline(W, 11, 150, 330, "#101c2c", false)}</g>
<g id="cw-near">${skyline(W, 5, 70, 230, "#16243a", true)}</g>
<ellipse id="cw-glow" cx="${r1(cx)}" cy="${r1(y1 - fs1 * 0.3)}" rx="${r1(Math.max(W * 0.6, 440))}" ry="320" fill="url(#cwg-glow)"/>
<rect y="${GROUND_Y}" width="${W}" height="${H - GROUND_Y}" fill="url(#cwg-road)"/>
<rect y="${GROUND_Y}" width="${W}" height="3" fill="#2c3d55"/>
<rect y="${GROUND_Y + 3}" width="${W}" height="2" fill="#f22945" opacity=".35"/>
<path id="cw-lane" d="${lane}" fill="#e6a52d" opacity=".85"/>
<path id="cw-lines" d="${lines}" fill="#ffffff" opacity="0"/>
<text id="cw-label" x="${r1(cx)}" y="${yLabel}" text-anchor="middle" font-family="${FONT}" font-size="${Math.max(13, Math.round(fs2 * 0.42))}" font-weight="800" letter-spacing="${r1(Math.max(3, fs2 * 0.16))}" fill="#f22945" opacity="0">DESPACHEFULL</text>
<g id="cw-l1" opacity="0"><text x="${r1(cx)}" y="${y1}" text-anchor="middle" font-family="${FONT}" font-size="${fs1}" font-weight="900" letter-spacing="${r1(-fs1 * 0.02)}" fill="#f5f7fb">${hello}</text><text id="cw-shine" x="${r1(cx)}" y="${y1}" text-anchor="middle" font-family="${FONT}" font-size="${fs1}" font-weight="900" letter-spacing="${r1(-fs1 * 0.02)}" fill="url(#cwg-shine)" opacity="0">${hello}</text></g>
<g id="cw-l2" opacity="0"><text x="${r1(cx)}" y="${y2}" text-anchor="middle" font-family="${FONT}" font-size="${fs2}" font-weight="600" fill="#cfd8e6">Seja bem-vindo(a)</text></g>
<g id="cw-moto">
<ellipse cx="610" cy="684" rx="430" ry="20" fill="#000" opacity=".55"/>
<ellipse cx="1260" cy="688" rx="420" ry="34" fill="url(#cwg-pool)"/>
<path d="M878 372L1760 210V650L878 404Z" fill="url(#cwg-beam)"/>
<g id="cw-trail"><rect x="-900" y="452" width="1150" height="11" rx="5.5" fill="url(#cwg-trail)"/><rect x="-700" y="596" width="1040" height="8" rx="4" fill="url(#cwg-trail2)"/></g>
${MOTO_ART}
</g>
<rect width="${W}" height="${H}" fill="url(#cwg-vig)"/>
</g>
</svg>`;
  }

  // Estado da cena no instante t (segundos): [id, atributo, valor].
  // A mesma função move a cena no app e gera o vídeo de prévia.
  function sceneFrame(t, L){
    const { W, s, cx, y1, y2 } = L;
    const out = [];
    const fade = outCubic(seg(t, 0, 0.45)) * (1 - seg(t, DURATION_S - 0.5, DURATION_S));
    out.push(["cw-root", "opacity", r1(fade * 100) / 100]);
    out.push(["cw-far", "transform", `translate(${r1(-t * 10)} 0)`]);
    out.push(["cw-near", "transform", `translate(${r1(-t * 26)} 0)`]);
    out.push(["cw-lane", "transform", `translate(${r1(-((t * 760) % 130))} 0)`]);

    // Moto: entra rápido, desacelera embaixo do nome e sai acelerando.
    const u = seg(t, 0.85, 3.95);
    const k = 0.62;
    const f = u + (k * Math.sin(2 * Math.PI * u)) / (2 * Math.PI);
    const x0 = -1030 * s - 40, x1 = W - 170 * s + 40;
    const mx = x0 + (x1 - x0) * f;
    const riding = u > 0 && u < 1;
    const speed = riding ? (1 + k * Math.cos(2 * Math.PI * u)) / (1 + k) : 0;
    const angle = (((mx - x0) / s) / WHEEL_R) * (180 / Math.PI);
    const bounce = Math.sin(t * 31) * 1.6 + Math.sin(t * 13) * 1.1;
    out.push(["cw-moto", "transform", `translate(${r1(mx)} ${r1(GROUND_Y + 8 - 679 * s)}) scale(${Math.round(s * 1000) / 1000})`]);
    out.push(["cw-wr", "transform", `rotate(${r1(angle % 360)} 352 575)`]);
    out.push(["cw-wf", "transform", `rotate(${r1(angle % 360)} 914 575)`]);
    out.push(["cw-body", "transform", `translate(0 ${r1(bounce)})`]);
    out.push(["cw-trail", "transform", `translate(255 0) scale(${r1(0.25 + speed * 0.9)} 1) translate(-255 0)`]);
    out.push(["cw-lines", "opacity", r1(Math.max(0, speed - 0.35) * 0.5 * 100) / 100]);
    out.push(["cw-lines", "transform", `translate(${r1(-((t * 2600) % W))} 0)`]);

    // Brilho vermelho atrás do nome: respira e acende quando a moto passa.
    const motoCenter = mx + 600 * s;
    const near = Math.exp(-Math.pow((motoCenter - cx) / (W * 0.28), 2));
    out.push(["cw-glow", "opacity", r1((0.7 + 0.15 * Math.sin(t * 3.2) + 0.35 * near) * 100) / 100]);

    // Texto passando: entra pela direita, para no centro e sai pela esquerda.
    const line = (id, y, tin, tout) => {
      const a = seg(t, tin, tin + 0.85), b = seg(t, tout, tout + 0.6);
      const dx = (1 - outExpo(a)) * W * 0.95 - inCubic(b) * W * 1.15;
      const skew = (1 - outExpo(a)) * 16 + inCubic(b) * 16;
      out.push([id, "opacity", a > 0 ? r1(Math.min(1, a * 4) * (1 - b * b) * 100) / 100 : 0]);
      out.push([id, "transform", `translate(${r1(cx + dx)} ${y}) skewX(${r1(skew)}) translate(${r1(-cx)} ${-y})`]);
    };
    line("cw-l1", y1, 0.3, 3.95);
    line("cw-l2", y2, 0.52, 4.07);
    out.push(["cw-label", "opacity", r1(seg(t, 0.25, 0.85) * (1 - seg(t, 3.9, 4.3)) * 100) / 100]);
    const sh = seg(t, 1.75, 2.95);
    out.push(["cw-shine", "opacity", sh > 0 && sh < 1 ? 1 : 0]);
    out.push(["cwg-shine", "gradientTransform", `translate(${r1(cx - W * 0.55 + sh * W * 1.1)} 0)`]);
    return out;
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

  function applyFrame(nodes, frame){
    for (const [id, attr, value] of frame) {
      const el = nodes[id];
      if (el) el.setAttribute(attr, value);
    }
  }

  function showCourierWelcome(user, options = {}){
    if (!user || !document.body) return null;
    if (document.getElementById("courierWelcome")) return null;
    const today = options.today || "";
    if (!shouldShowCourierWelcome({ userId: user.id, today, fromLogin: !!options.fromLogin })) return null;
    markShown(user.id, today);

    const name = firstName(user.name);
    const reduced = prefersReducedMotion();
    const vw = window.innerWidth || 390, vh = window.innerHeight || 844;
    const L = layout((H * vw) / vh, name.length);

    const overlay = document.createElement("div");
    overlay.id = "courierWelcome";
    overlay.className = "courier-welcome";
    overlay.setAttribute("role", "status");
    overlay.setAttribute("aria-live", "polite");
    overlay.innerHTML = `${sceneMarkup(L)}<span class="cw-sr"></span><div class="cw-skip">Toque para pular</div>`;
    // O nome entra como texto puro, nunca como HTML.
    overlay.querySelectorAll(".cw-name").forEach((el) => { el.textContent = name; });
    overlay.querySelectorAll(".cw-comma").forEach((el) => { el.textContent = name ? ", " : ""; });
    overlay.querySelector(".cw-sr").textContent = name ? `Olá, ${name}. Seja bem-vindo(a)` : "Olá. Seja bem-vindo(a)";

    const nodes = {};
    overlay.querySelectorAll("[id]").forEach((el) => { nodes[el.id] = el; });

    let closed = false, raf = 0, timer = null;
    const close = () => {
      if (closed) return;
      closed = true;
      cancelAnimationFrame(raf);
      clearTimeout(timer);
      overlay.classList.add("cw-leaving");
      setTimeout(() => overlay.remove(), 480);
    };
    overlay.addEventListener("click", close);
    overlay.addEventListener("keydown", close);
    document.body.appendChild(overlay);

    // Nome muito comprido: diminui a fonte até caber na tela.
    try {
      const first = nodes["cw-l1"].firstElementChild;
      const width = first.getComputedTextLength();
      if (width > L.W * 0.92) {
        const size = Math.floor(L.fs1 * (L.W * 0.92) / width);
        nodes["cw-l1"].querySelectorAll("text").forEach((el) => el.setAttribute("font-size", size));
      }
    } catch {}

    if (reduced) {
      // Sem movimento: mostra a cena parada, com a moto no centro.
      applyFrame(nodes, sceneFrame(2.4, L).filter(([id]) => id !== "cw-shine"));
      timer = setTimeout(close, REDUCED_DURATION_MS);
    } else {
      let start = 0;
      const tick = (now) => {
        if (closed) return;
        if (!start) start = now;
        const t = (now - start) / 1000;
        applyFrame(nodes, sceneFrame(Math.min(t, DURATION_S), L));
        if (t >= DURATION_S) { close(); return; }
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
      timer = setTimeout(close, DURATION_S * 1000 + 1500); // garantia se a animação travar
    }
    return { close };
  }

  window.showCourierWelcome = showCourierWelcome;
  window.__courierWelcome = { firstName, shouldShowCourierWelcome, layout, sceneMarkup, sceneFrame, DURATION_S };
})();
