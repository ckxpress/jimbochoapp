/**
 * Usernames and the address of a reader's public page, /@<username>.
 *
 * Shared by the browser and the Worker, so both say the same thing about
 * which names are allowed. The rules are 3ook.com's: 5 to 20 of a-z 0-9 - _.
 */
(function (root) {
  'use strict';

  var MIN = 5;
  var MAX = 20;

  // Names that would pass for the shop itself.
  var RESERVED = ['admin', 'administrator', 'official', 'support', 'service', 'system', 'moderator',
    'justbooks', 'justbooks-store', 'justbooks_store', 'justbooksstore', 'jimbocho', 'yishou', 'yishoubooks'];

  /** As stored: no @ in front, no spaces around it, lower case. */
  function clean(text) {
    return String(text === null || text === undefined ? '' : text).trim().replace(/^@/, '').toLowerCase();
  }

  function valid(name) {
    return name.length >= MIN && name.length <= MAX && /^[a-z0-9_-]+$/.test(name);
  }

  function reserved(name) {
    return RESERVED.indexOf(name) !== -1;
  }

  /** The address of a person's page. Someone the API gave no username for
   * still has the address from before Dec 2026. */
  function href(user) {
    return user.username ? '/@' + user.username : '/#/u/' + encodeURIComponent(user.uid);
  }

  /** The username in an address, still encoded, or null if it is not one.
   * Some apps write the @ of a shared link as %40. /node/ is where these
   * pages were for a few hours on 22 Dec 2026. */
  function keyIn(pathname) {
    var m = /^\/(?:@|%40|node\/)([^/]+)\/?$/i.exec(pathname);
    return m ? m[1] : null;
  }

  var api = { MIN: MIN, MAX: MAX, clean: clean, valid: valid, reserved: reserved, href: href, keyIn: keyIn };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.UserUrl = api;
})(typeof window !== 'undefined' ? window : null);
