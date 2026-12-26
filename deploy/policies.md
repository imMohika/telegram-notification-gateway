# Permissions and message templates

An owner can open a bot or credential in the private controller and choose **Permissions → Content rules**. Use **‹ Back** to return to the draft. Choose **Review changes**, inspect the effective policy for each binding, then choose **Confirm**. Cancel discards the draft.

A request must pass the rules on both the bot and its credential. A token-only relay uses the bot rules alone. New credentials follow each connected bot’s current permissions, including future changes. Existing credentials retain their saved method lists and rate caps. To switch an existing credential, choose **Inherit bot permissions** in its permission draft. This clears its method, destination, content and rate restrictions. Check each binding before confirming. Expiry, network restrictions and callback setup stay unchanged.

Under **What to send → Methods**, choose **Inherit**, **Allow** or **Deny** for an individual method. Both Inherit and Allow require bot approval. Allow records an explicit choice. Deny blocks the method even if the bot enables it later. **Inherit methods** clears only method exceptions. Selecting a fixed method preset blocks unlisted methods.

Under **Customize → Rate limit**, choose **Inherit** to use the bot’s shared quota. A numeric credential limit adds a separate cap across all its bindings. The per-chat limit still applies. Under **Content rules**, use **Inherit formatting** to remove a credential formatting override.

## Start with a preset

Under **Permissions → Customize → Presets**, choose **Text notifications** for identity and text, **Notifications + media** to include rich messages, photos, documents and albums, **Interactive messages** for text, edits, polling and callback answers, or **Template-only messages** for named text templates. **Custom permissions** keeps the draft intact. See the [exact method lists](./controller-design.md#policy-and-simulation). Built-ins preserve existing content constraints. Template-only also sets the allowed names. Buttons need independent intake, delivery and clicker settings.

Choose **Apply to draft** after comparing the additions, removals and retained limits. The draft still needs **Review changes → Confirm**. For a shared key, inspect every binding with **Next ›** before confirming. **Why these permissions?** identifies which policy blocks a method and shows each source’s limits. **Compare changes** on an existing grant shows its previous settings.

**Save as preset** stores a named version of methods, rate, topics, upload, template-name and other content limits. It omits destination lists, template bodies, bot bindings, networks and expiry. Reusing the name creates a revision after comparison. Choose **Saved presets →** a name **→ History** to inspect and apply an older version. Grants keep their approved snapshots when a preset changes.

## Restrict networks

Open **Networks** in **Bot settings** or **App settings**. **Add network** accepts an IPv4 or IPv6 host or CIDR range. Confirm the before and after lists. Every enabled list must match. **Test IP access** checks both levels for the selected binding without sending. For multi-bot credentials, use **Next bot**. Removing the last range blocks every address. **Disable** removes that level’s restriction. Changing a network affects the next decision, including open polls and queued work.

## Content rules

| Control | Effect |
| --- | --- |
| Topics | Enter up to 16 numeric chat and topic pairs such as `-100123:7 -100123:12`. A send must include a matching `chat_id` and `message_thread_id`. Topic IDs are local to each chat. This rule blocks replies. Enter `all` to clear it. |
| Attachments | Choose the permitted Telegram media types. The gateway checks every album item. A thumbnail counts as a photo. An empty selection blocks media. These rules govern the Telegram media fields. They do not inspect file contents or validate MIME types. |
| Upload limit | Set the combined file limit in bytes, including thumbnails. A limit rejects Telegram file IDs and remote media because the gateway cannot verify their sizes. The smallest configured limit applies. The entire multipart body must also fit within 64 MiB. Enter `clear` to remove the local limit. |
| Plain text only | Block explicit parse modes and entity lists, including nested captions and quoted text. |
| Template access | Enter up to eight allowed names. The grant can use only `sendMessage` with those defined templates. It cannot send free text, provide custom button labels or answers, edit messages or send media. An enabled `getMe` still works. Enter a single dash (`-`) to remove the restriction on this policy. |

**Rich messages** require formatting permission. Use explicit `rich_message.blocks` if either policy restricts attachment types or upload sizes. HTML and Markdown can embed remote media outside the media list. Inline media must use HTTPS or a Telegram reference. Use a quoted src as the first HTML attribute or a direct Markdown image destination. The gateway checks nested blocks, media references and thumbnails before dispatch.

Ordinary links are allowed, including in template variables, button labels and callback answers. The gateway ignores the retired `allowUrls` setting in saved policies and presets. For tightly controlled notifications, use fixed templates without free-form variables and restrict attachments.

For [interactive notifications](./buttons.md), enable a destination for each caller. The `editMessageReplyMarkup` permission allows changes to buttons on a caller’s own text, rich messages, photos and documents.

When `editMessageText` is enabled, the gateway checks the original text message against the same bot, numeric chat ID and credential within a 30-day window. Token-only relay users share one identity for each approved token revision. A replacement relay token cannot edit messages sent under its predecessor. Rotating an issued credential preserves its identity. The gateway stores a keyed fingerprint of the chat ID, the bot, credential, message and topic identifiers, and the send time. It removes ownership records after 30 days. Topic restrictions also apply to the original message's recorded topic. An absent ownership record blocks the edit.

## Define a reusable template

1. Open **Content rules** on the bot. Choose **Define templates → Add or replace**.
2. Enter `backup Backup for {{host}} finished with status {{status}}.` using a space after the name.
3. Return to the draft. Confirm the bot policy. A definition alone leaves other sends available.
4. To require this template for one caller, open its credential. Under **Template access**, enter `backup`. Review and confirm the change.

The caller can now send the following request. Use the same gateway URL and authentication as a normal text send.

```http
POST /bot<virtual-token>/sendMessage HTTP/1.1
Host: telegram.example.com
Content-Type: application/json

{
  "chat_id": "-100123",
  "template": "backup",
  "variables": { "host": "db-01", "status": "OK" },
  "disable_notification": true
}
```

Telegram receives the plain text `Backup for db-01 finished with status OK.` The gateway removes the template name and variables. The only other optional request fields for a template are `message_thread_id`, `disable_notification` and `protect_content`. For form inputs, encode `variables` as a JSON object string.

Each bot can hold eight templates. Each name starts with an ASCII letter and can contain up to 32 letters, digits, underscores and hyphens in total. Variable names follow the same rules with hyphens excluded. Names are case-sensitive. A definition can contain up to 1,024 characters and 16 distinct variables. Use braces only for placeholders. Supply exactly the required variables as strings of up to 256 characters each. Fixed templates can omit `variables`. Values are inserted literally once. The rendered message must contain 1–4,096 characters.

Use nonsecret template text. The controller receives definitions in chat and stores them in the bot policy. Audit entries omit definition text. Replacing a definition affects every grant using that name. Deleting a definition prevents further use of that name, including at queued dispatch.

## Simulate a request

Under **App access**, open an app and choose **Check permissions**. Select a bound bot if necessary. For a token-only relay, open **My bots**, select the bot and choose **Check permissions**.

Choose a method. For methods that need parameters, send a sample JSON object using synthetic content. Keep all credentials and real notification content out of chat. The controller checks the current binding, status, expiry, destination, ownership for edits, content rules and the cost of an album against the full quota. It explains denials privately.

The simulator sends no notification, records no gateway activity and consumes no quota. It cannot test binary uploads, remaining rate-window capacity, network admission, Telegram connectivity or the sending bot's actual permissions in a chat. Use **Networks → Test IP access** separately to check an address.
