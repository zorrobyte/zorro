# Preferences

Owner settings for Zorro's name, persona, avatar, configured model and thinking level. It also links to other installed plugins' settings pages; those plugins own their own settings.

## Use

Enabled by default. Open `/preferences`. Choose a configured model and a supported thinking level (off, low, high or xhigh). Provider definitions and credentials still belong in config.yaml and secrets.env, not this page. Use defaults to return to the configured choices. The current model and thinking take effect on the main agent, and side chats and background components copy their relevant settings at the appropriate turn or run boundary.

## Storage

- `IDENTITY.md`: name and identity text.
- `SOUL.md`: persona and instructions.
- `preferences.json`: persisted model and thinking overrides; older identity/persona fields are migrated by the plugin when saved.
- `avatar.rgba64`: optional custom avatar.

These live in Zorro's home. Edit identity and soul through the UI or directly in a text editor. The plugin checks for edits roughly every two seconds; invalid pages leave the previous usable version active and show a problem rather than silently overwriting the file. The owner page editor uses a content digest to reject stale saves. Writes are serialized to avoid conflicting saves from multiple devices.

## Owner API

| Request | Purpose |
| --- | --- |
| `GET /preferences` | Settings page |
| `GET /preferences/state` | Effective choices, warnings, model list and installed settings links |
| `POST /preferences` | Update selected preferences |
| `GET /identity/pages` | Identity and soul text with digests |
| `POST /identity/pages` | Save one page with its previous digest |
| `GET /identity/avatar`, `POST /identity/avatar` | Read/save owner avatar |

No assistant tools are registered by this plugin. It validates model selections, applies settings to the runtime and avoids logging owner-entered content. A change that is saved but cannot be applied is reported separately and may require restart.

## Implementation and checks

`identity.ts` and `profile.ts` read and validate identity pages; `models.ts` checks available model/thinking choices; `store.ts` persists preferences; `avatar.ts` handles the avatar; `index.ts` supplies lifecycle and routes.

Run `node --test tests/preferences.test.ts tests/identity.test.ts tests/avatar.test.ts tests/profile-panel.test.ts tests/settingsui.test.ts`.
