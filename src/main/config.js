'use strict';
/** Links TGDrive is allowed to open for the user, in one place.
 *
 *  SAFI — TUTORIAL VIDEOS: there are two, and each link goes between
 *  the quotes on its own line below. A button switches itself on as
 *  soon as its link is there; while the quotes are empty, the button
 *  shows "soon" instead of opening a dead link.
 *
 *  1. KEY_TUTORIAL_VIDEO_URL — how to get your api_id/api_hash from
 *     my.telegram.org. This is the Tutorial button on the API key
 *     screen, the first thing a new user sees.
 *  2. HOW_TO_USE_VIDEO_URL — how to use TGDrive itself. The same
 *     link powers the "How to use" button on the API key screen and
 *     the row under Appearance in Settings. */
const KEY_TUTORIAL_VIDEO_URL = 'https://youtu.be/lBSwCwXLLM4';
const HOW_TO_USE_VIDEO_URL = 'https://youtu.be/ZB5xjCrTg5s';
const MY_TELEGRAM_URL = 'https://my.telegram.org';

module.exports = { KEY_TUTORIAL_VIDEO_URL, HOW_TO_USE_VIDEO_URL, MY_TELEGRAM_URL };
