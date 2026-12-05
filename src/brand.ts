/**
 * Centralized branding & namespacing constants for DSH WorkBuddy Pro.
 *
 * Keeping every package/route/provider identifier in one Node-free module
 * minimizes diff surface against upstream `molly-ovo/dsh-workbuddy-oauth` so
 * automated upstream merges stay clean.
 *
 * @module dsh-workbuddy-pro/brand
 */

/** npm / DSH bundle package name. */
export const PLUGIN_PACKAGE_NAME = 'dsh-workbuddy-pro'

/** Human-facing display name. */
export const PLUGIN_DISPLAY_NAME = 'DSH WorkBuddy Pro'

/** Host Cordis plugin name. */
export const CORDIS_PLUGIN_NAME = 'llm-workbuddy-pro'

/** Browser Cordis plugin name. */
export const CLIENT_PLUGIN_NAME = 'dsh-workbuddy-pro-client'

/** Provider id for China (domestic) WorkBuddy accounts. */
export const PROVIDER_CN = 'workbuddy-pro'

/** Provider id for Global (international) WorkBuddy accounts. */
export const PROVIDER_GLOBAL = 'workbuddy-pro-ai'

/** Composer probe control slot id (distinct from connect and oauth). */
export const PROBE_SLOT_ID = 'workbuddy-pro-probe'

/** Injected stylesheet tag id. */
export const STYLE_TAG_ID = 'dsh-workbuddy-pro/client'

/** Browser locale namespace. */
export const LOCALE_NAMESPACE = 'workbuddyPro'

/** Read-only status endpoint path. */
export const STATUS_PATH = '/plugins/dsh-workbuddy-pro/status'

/** CN control endpoint path. */
export const CONTROL_PATH_CN = '/plugins/dsh-workbuddy-pro/control'

/** Global control endpoint path. */
export const CONTROL_PATH_GLOBAL = '/plugins/dsh-workbuddy-pro/ai/control'

/** Control authorization header name. */
export const CONTROL_KEY_HEADER = 'x-workbuddy-pro-key'

/** Native DSH-Go panel id (matches package.json dshGo.contributes.panels). */
export const DSHGO_PANEL_ID = 'wb-pro-console'

/** Native DSH-Go composer capsule id (matches package.json dshGo.contributes["composer.actions"]). */
export const DSHGO_COMPOSER_ACTION_ID = 'open-wb-pro'

/** Log line prefix. */
export const LOG_PREFIX = 'dsh-workbuddy-pro'

/** Upstream repository mirrored for protocol/gateway updates. */
export const UPSTREAM_REPO = 'molly-ovo/dsh-workbuddy-oauth'
