/* ==========================================================================
   CHIPAKK — Homepage Claymorphism UI Enhancement Script
   Handles only homepage visual polish:
   - Header scroll elevation state
   - Mobile Bottom Nav account trigger forwarding to existing #accountBtn
   - Synced pagination dots for mobile horizontal #productsGrid carousel
   Does not alter cart, search, auth, checkout, or backend logic.
   ========================================================================== */
(function initChipakkHomeClay() {
  if (!document.body || !document.body.classList.contains('home-clay-ui')) return;

  // 1. Frosted header elevation state on scroll
  var header = document.querySelector('.site-header');
  if (header) {
    var syncHeaderScroll = function () {
      header.classList.toggle('is-scrolled', window.scrollY > 12);
    };
    syncHeaderScroll();
    window.addEventListener('scroll', syncHeaderScroll, { passive: true });
  }

  // 2. Forward mobile bottom dock Account tap to existing #accountBtn workflow
  var mobileAccountBtn = document.getElementById('mobileBottomAccountBtn');
  if (mobileAccountBtn) {
    mobileAccountBtn.addEventListener('click', function () {
      var accountBtn = document.getElementById('accountBtn');
      if (accountBtn) {
        accountBtn.click();
      } else {
        window.location.href = 'account.html';
      }
    });
  }

  // 3. Keep mobile search panel placeholder concise so it never clips on small viewports
  var searchPanelInput = document.getElementById('searchPanelInput');
  if (searchPanelInput && window.matchMedia && window.matchMedia('(max-width: 767px)').matches) {
    searchPanelInput.setAttribute('placeholder', 'Search stickers\u2026');
  }

  // 4. Mobile horizontal trending carousel pagination dots
  var productsGrid = document.getElementById('productsGrid');
  if (productsGrid) {
    var dotsHost = document.createElement('div');
    dotsHost.className = 'clay-mobile-dots';
    dotsHost.id = 'clayTrendingDots';
    dotsHost.setAttribute('aria-hidden', 'true');
    productsGrid.insertAdjacentElement('afterend', dotsHost);

    var rebuildDots = function () {
      var cards = productsGrid.querySelectorAll('.product-card');
      dotsHost.innerHTML = '';
      if (cards.length < 2) return;

      var maxDots = Math.min(cards.length, 6);
      for (var i = 0; i < maxDots; i += 1) {
        (function (index) {
          var dot = document.createElement('button');
          dot.type = 'button';
          dot.className = 'dot' + (index === 0 ? ' is-active' : '');
          dot.tabIndex = -1;
          dot.addEventListener('click', function () {
            var target = cards[index];
            if (target) {
              target.scrollIntoView({ behavior: 'smooth', inline: 'start', block: 'nearest' });
            }
          });
          dotsHost.appendChild(dot);
        })(i);
      }
    };

    var syncActiveDot = function () {
      var dots = dotsHost.querySelectorAll('.dot');
      if (!dots.length) return;
      var firstCard = productsGrid.querySelector('.product-card');
      if (!firstCard) return;
      var step = firstCard.offsetWidth + 14;
      var idx = step > 0 ? Math.round(productsGrid.scrollLeft / step) : 0;
      idx = Math.max(0, Math.min(dots.length - 1, idx));
      dots.forEach(function (dot, i) {
        dot.classList.toggle('is-active', i === idx);
      });
    };

    rebuildDots();
    productsGrid.addEventListener('scroll', syncActiveDot, { passive: true });

    if (typeof MutationObserver !== 'undefined') {
      var gridObserver = new MutationObserver(function () {
        rebuildDots();
        syncActiveDot();
      });
      gridObserver.observe(productsGrid, { childList: true });
    }
  }
})();
