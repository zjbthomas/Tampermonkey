// ==UserScript==
// @name         Steam Wishlist Language Highlighter
// @version      1.1
// @description  Highlight Steam wishlist games if they do not support Chinese
// @author       deXaint
// @match        https://store.steampowered.com/wishlist/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=store.steampowered.com
// @grant        GM_xmlhttpRequest
// @connect      raw.githubusercontent.com
// @license      MIT
// ==/UserScript==

(function() {
  'use strict';

  let triggerLimit = false;

  let languagesMap = {};
  let supportChinese = false;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', main);
  } else {
    main();
  }

  function main() {
    // Load language map using GM_xmlhttpRequest
    GM_xmlhttpRequest({
      method: 'GET',
      url: 'https://raw.githubusercontent.com/zjbthomas/SteamOnlineChecker/main/languages.txt',
      onload: function(response) {
        if (response.status !== 200) {
          console.error('Failed to load language file:', response.status);
          return;
        }

        response.responseText.split('\n').forEach(line => {
          const [id, supported] = line.trim().split(',');
          if (id && supported) {
            languagesMap[id] = supported.toLowerCase() === 'true';
          }
        });

        runWatcher(languagesMap);
      },
      onerror: function(err) {
        console.error('GM_xmlhttpRequest error:', err);
      }
    });
  }

  function runWatcher(languagesMap) {
    waitForElement('.PE-3oq-yIvg-').then(input => {
      if (!input) {
        console.error('Wishlist game not found!');
        return;
      }

      filterWishlistList(languagesMap);

      const observer = new MutationObserver(() =>
        limitFunction(() => filterWishlistList(languagesMap))
      );

      observer.observe(document.body, {
        childList: true,
        subtree: true
      });
    });
  }

  function filterWishlistList(languagesMap) {
    const games = Array.from(
      document.querySelectorAll('.PE-3oq-yIvg-')
    );

    games.forEach(game => {
      const appLink = game.querySelector(
        'a[href*="store.steampowered.com/app/"]'
      );

      if (!appLink) {
        return;
      }

      const match = appLink.href.match(/\/app\/(\d+)/);

      if (!match) {
        return;
      }

      const appId = match[1];

      game.dataset.id = appId;

      if (languagesMap[appId] === false) {
        addLangInfo(game);
      } else {
        removeLangInfo(game);
      }
    });

    triggerLimit = false;
  }

  function limitFunction(f) {
    if (!triggerLimit) {
      triggerLimit = true;
      setTimeout(f, 50);
    }
  }

  function addLangInfo(g) {
    if (!g) return;

    if (supportChinese === false) {
      g.style.setProperty(
        'background',
        'rgba(255, 0, 0, 0.2)',
        'important'
      );
    }
  }

  function removeLangInfo(g) {
    if (!g) return;

    g.style.removeProperty('background');
  }

  function waitForElement(selector, timeout = 15000) {
    return new Promise((resolve) => {
      const el = document.querySelector(selector);
      if (el) return resolve(el);

      const observer = new MutationObserver(() => {
        const el = document.querySelector(selector);

        if (el) {
          observer.disconnect();
          resolve(el);
        }
      });

      observer.observe(document.documentElement, {
        childList: true,
        subtree: true
      });

      setTimeout(() => {
        observer.disconnect();
        resolve(null);
      }, timeout);
    });
  }

})();