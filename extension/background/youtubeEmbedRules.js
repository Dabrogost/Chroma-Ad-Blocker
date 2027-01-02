/**
 * Dynamic MV3 DNR rule for YouTube /watch server-side ad-free playback.
 * Sets Referer: https://www.youtube-nocookie.com/ strictly on the single
 * encryptedHostFlags mint request.
 */

'use strict';

export const YOUTUBE_EMBED_MINT_RULE_ID = 3100;

function normalizeDomain(domain) {
  return typeof domain === 'string'
    ? domain.trim().toLowerCase().replace(/^\.+|\.+$/g, '')
    : '';
}

function isYoutubeWhitelisted(whitelist) {
  if (!Array.isArray(whitelist)) return false;
  return whitelist.some(domain => {
    const normalized = normalizeDomain(domain);
    return normalized === 'youtube.com' || normalized === 'www.youtube.com';
  });
}

export function getYoutubeEmbedRules(config, whitelist = []) {
  if (!config || config.enabled === false || config.stripping !== true) return [];
  if (isYoutubeWhitelisted(whitelist)) return [];

  return [
    {
      id: YOUTUBE_EMBED_MINT_RULE_ID,
      priority: 10,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          {
            header: 'Referer',
            operation: 'set',
            value: 'https://www.youtube-nocookie.com/'
          }
        ]
      },
      condition: {
        regexFilter: '^https://www\\.youtube\\.com/embed/jNQXAC9IVRw\\?eb=1$',
        resourceTypes: ['xmlhttprequest', 'other']
      }
    }
  ];
}
