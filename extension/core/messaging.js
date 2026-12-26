/**
 * Chroma Ad-Blocker Shared Messaging Utilities
 *
 * Note: Script is multi-injected. window property assignment bypasses
 * const/let declaration conflicts across injections.
 */

if (typeof window.MSG === 'undefined') {
  /**
   * Global message type definitions for consistent communication.
   * NOTE: Keep in sync with messageTypes.js (the ES-module form used by
   * background.js). Content scripts are loaded as non-modules so cannot
   * import that file.
   */
  window.MSG = {
    CONFIG_GET: 'CONFIG_GET',
    CONFIG_SET: 'CONFIG_SET',
    CONFIG_EXPORT: 'CONFIG_EXPORT',
    CONFIG_IMPORT: 'CONFIG_IMPORT',
    CONFIG_UPDATE: 'CONFIG_UPDATE',
    STATS_GET: 'STATS_GET',
    STATS_EVENT_BATCH: 'STATS_EVENT_BATCH',
    STATS_RESET: 'STATS_RESET',
    STATS_EXPORT: 'STATS_EXPORT',
    STATS_SETTINGS_SET: 'STATS_SETTINGS_SET',
    WHITELIST_GET: 'WHITELIST_GET',
    WHITELIST_ADD: 'WHITELIST_ADD',
    WHITELIST_REMOVE: 'WHITELIST_REMOVE',
    FPR_WHITELIST_GET: 'FPR_WHITELIST_GET',
    FPR_WHITELIST_ADD: 'FPR_WHITELIST_ADD',
    FPR_WHITELIST_REMOVE: 'FPR_WHITELIST_REMOVE',
    SUBSCRIPTION_GET:     'SUBSCRIPTION_GET',
    SUBSCRIPTION_SET:     'SUBSCRIPTION_SET',
    SUBSCRIPTION_REFRESH: 'SUBSCRIPTION_REFRESH',
    SUBSCRIPTION_ADD:     'SUBSCRIPTION_ADD',
    SUBSCRIPTION_REMOVE:  'SUBSCRIPTION_REMOVE',
    USER_SCRIPTLETS_GET: 'USER_SCRIPTLETS_GET',
    USER_SCRIPTLET_SOURCE_GET: 'USER_SCRIPTLET_SOURCE_GET',
    USER_SCRIPTLET_SOURCE_ADD: 'USER_SCRIPTLET_SOURCE_ADD',
    USER_SCRIPTLET_SOURCE_UPDATE: 'USER_SCRIPTLET_SOURCE_UPDATE',
    USER_SCRIPTLET_SOURCE_REFRESH: 'USER_SCRIPTLET_SOURCE_REFRESH',
    USER_SCRIPTLET_SOURCE_REMOVE: 'USER_SCRIPTLET_SOURCE_REMOVE',
    USER_SCRIPTLET_RULES_SET: 'USER_SCRIPTLET_RULES_SET',
    HEALTH_GET: 'HEALTH_GET',
    LOG_GET: 'LOG_GET',
    UPDATE_CHECK: 'UPDATE_CHECK',
    UPDATE_PACKAGE_INSPECT: 'UPDATE_PACKAGE_INSPECT',
    PROXY_CONFIG_GET: 'PROXY_CONFIG_GET',
    PROXY_CONFIG_SET: 'PROXY_CONFIG_SET',
    PROXY_TEST: 'PROXY_TEST',
    ZAPPER_START: 'ZAPPER_START',
    ZAPPER_SAVE_RULE: 'ZAPPER_SAVE_RULE',
    ZAPPER_RULES_GET: 'ZAPPER_RULES_GET',
    ZAPPER_RULE_REMOVE: 'ZAPPER_RULE_REMOVE',
    ZAPPER_RULE_SET: 'ZAPPER_RULE_SET'
  };
}

if (typeof window.notifyBackground === 'undefined') {
  /**
   * Sends a message to the background service worker with unified error handling.
   * @param {Object} message - The message object to send.
   * @returns {Promise<any>} - A promise that resolves with the background's response.
   */
  window.notifyBackground = function(message) {
    try {
      return chrome.runtime.sendMessage(message).catch(err => {
        // Log warnings only in extension pages (like popup.html) to keep content console clean
        if (typeof window !== 'undefined' && window.location.protocol === 'chrome-extension:') {
           console.warn('[Chroma Ad-Blocker] Messaging error:', err);
        }
        return null;
      });
    } catch (err) {
      return Promise.resolve(null);
    }
  };
}
