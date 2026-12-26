import { Menu } from "@grammyjs/menu"
import { Clock, Effect, Layer, Redacted, Schema } from "effect"
import { Bot, GrammyError, type Context } from "grammy"
import { Registry, Settings } from "../services/contracts.ts"
import { Reader } from "../services/members.ts"
import type { Role } from "../services/roles.ts"
import { resolveSelection, selection } from "./selection.ts"
import { button, Operator, type Button, type Page, type Step } from "./ui.ts"
import { controllerEntities } from "./format.ts"
import { home } from "./views.ts"
import { opaqueId, widgetHtml, widgetState } from "./widget.ts"

interface Session {
  messageId: number
  role: Role
  revision: number
  picker: ReturnType<typeof selection> | undefined
  expires: number
  rows: (Button & { nonce: string })[][]
  input: Page["input"]
  protectedText: boolean
  copy: Page["code"] | null
  miniApp: Page["miniApp"]
  example: Page["example"]
  command: Page["command"]
  widget: ReturnType<typeof widgetState>
}

// grammY treats menu coordinates as hexadecimal. Validate the whole coordinate
// and the current button before its parser attempts to index a dynamic row.
const validCoordinate = Schema.is(Schema.String.check(Schema.isPattern(/^(?:0|[1-9a-f][0-9a-f]?)$/)))
function currentButton(session: Session, data: string | undefined) {
  if (!data) return false
  const [id, row, col, nonce] = data.split("/", 4)
  if (id !== "ctl" || !validCoordinate(row) || !validCoordinate(col) || !nonce) return false
  const offset = Number(session.copy !== undefined || !!session.example) + Number(!!session.miniApp) + Number(!!session.command)
  return session.rows[parseInt(row, 16) - offset]?.[parseInt(col, 16)]?.nonce === nonce
}

const ttl = 5 * 60_000
const outdated = "This menu closed. Use the latest message or /start to resume saved setup."

// Long lists of numeric IDs, topics or IPv6 ranges may exceed Telegram's
// message limit. Never truncate a grant review or repeat an action to page it.
function fit(page: Page): Page {
  if (page.text.length <= 4000 || page.code || page.picker) return page
  const chunks: string[] = []
  let rest = page.text
  while (rest.length > 3900) {
    const stop = Math.max(rest.lastIndexOf("\n", 3900), rest.lastIndexOf(", ", 3900))
    const at = stop > 500 ? stop + 1 : /[\uD800-\uDBFF]/.test(rest[3899]!) ? 3899 : 3900
    chunks.push(rest.slice(0, at))
    rest = rest.slice(at)
  }
  chunks.push(rest)
  const part = (index: number): Page => ({
    ...(index === chunks.length - 1 ? page : {}),
    text: `Part ${index + 1} of ${chunks.length}\n\n${chunks[index]}`,
    rows: [
      [
        ...(index ? [button("‹ Previous part", Effect.sync(() => part(index - 1)))] : []),
        ...(index < chunks.length - 1 ? [button("Next part ›", Effect.sync(() => part(index + 1)))] : []),
      ],
      ...(index === chunks.length - 1 ? page.rows : []),
    ],
  })
  return part(0)
}

// Only the latest page is actionable. Buttons carry random capabilities, never
// commands or target IDs. The registry also checks revisions at mutation time.
export const wireController = Effect.fn("controller.install")(function* (bot: Bot) {
  const registry = yield* Registry
  const { publicOrigin } = yield* Settings
  const context = yield* Effect.context<Registry | Settings>()
  const execute = Effect.runPromiseWith(context)
  const lifetime = yield* Effect.acquireRelease(
    Effect.sync(() => new AbortController()),
    (controller) => Effect.sync(() => controller.abort()),
  )
  const run = <A, E>(step: Effect.Effect<A, E, Registry | Settings>) =>
    execute(step, { signal: lifetime.signal })
  bot.api.config.use((prev, method, payload, signal) =>
    prev(method, payload, signal ?? grammySignal(lifetime.signal)))
  const sessions = new Map<string, Session>()
  function closeSession(actor: string) {
    sessions.delete(actor)
    registry.toolSessions.delete(actor)
  }
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.toolSessions.clear()))

  bot.use(async (ctx, next) => {
    const actor = String(ctx.from?.id)
    const member = await run(registry.member(actor))
    const role = member?.role
    if (!role) { closeSession(actor); return }
    if (ctx.chat?.type !== "private" || ctx.from?.is_bot ||
      ctx.chat.id !== ctx.from?.id || ctx.businessConnectionId) return

    const session = sessions.get(actor)
    // A verified, expired keyboard can reopen Home. Never dispatch its old action.
    if (session && (session.role !== role || session.revision !== member.revision ||
      (!ctx.callbackQuery && session.expires <= await run(Clock.currentTimeMillis)))) {
      closeSession(actor)
      if (session.picker && ctx.message) {
        await ctx.reply(outdated, { reply_markup: { remove_keyboard: true } })
        if (!ctx.message.text?.startsWith("/")) return
      }
      if (session.input && ctx.message?.text && !ctx.message.text.startsWith("/")) {
        await ctx.reply(outdated)
        return
      }
    }
    if (ctx.callbackQuery) {
      const message = ctx.callbackQuery.message
      const active = sessions.get(actor)
      if (!message || !message.date || message.from?.id !== ctx.me.id || !active ||
        message.message_id !== active.messageId || !currentButton(active, ctx.callbackQuery.data)) {
        await ctx.answerCallbackQuery({ text: outdated })
        return
      }
    }
    await next()
  })

  const menu = new Menu("ctl", {
    autoAnswer: false,
    // currentButton already verifies a fresh nonce for every button. The default
    // label/shape hash can contain NUL, invalidating the entire keyboard.
    fingerprint: () => "verified-button",
    onMenuOutdated: async (ctx) => { await ctx.answerCallbackQuery({ text: outdated }) },
  }).dynamic((ctx, range) => {
    const actor = String(ctx.from?.id)
    const session = sessions.get(actor)
    if (!session) return
    // Keep the same keyboard shape for callback verification. Telegram handles
    // copy_text on the client. No copy operation ever reaches a callback.
    if (session.miniApp) range.webApp(session.miniApp.text, session.miniApp.url).row()
    if (session.copy !== undefined) {
      range.copyText("Copy one-time code", session.copy ? Redacted.value(session.copy) : "Expired").row()
    } else if (session.example) {
      range.copyText("Copy HTTP example", session.example).row()
    }
    if (session.command) range.copyText("Copy command", session.command).row()
    for (const row of session.rows) {
      for (const item of row) {
        range.text({ text: item.text, payload: item.nonce }, async (callback) => {
          if (callback.match !== item.nonce || sessions.get(actor) !== session) {
            await callback.answerCallbackQuery({ text: outdated })
            return
          }
          closeSession(actor)
          const expired = session.expires <= await run(Clock.currentTimeMillis)
          await callback.answerCallbackQuery(expired ? { text: "Menu expired. Nothing changed." } : {}).catch(() => undefined)
          if (expired) {
            await render(callback, home(), false, session)
            return
          }
          await render(callback, item.next, item.openWidget, session)
        })
      }
      range.row()
    }
  })

  async function render(ctx: Context, step: Step, widgets = false, previous?: Session): Promise<boolean> {
    const actor = String(ctx.from?.id)
    const member = await run(registry.member(actor))
    const role = member?.role
    if (!role) return false
    const screen: Page = fit(await run(step.pipe(
      Effect.provideService(Operator, actor),
      Effect.provideService(Reader, actor),
      Effect.catchTag("GatewayError", (error) => Effect.gen(function* () {
        yield* Effect.logWarning("Controller action declined").pipe(Effect.annotateLogs({ reason: error.kind }))
        return {
          text: error.kind === "Unavailable"
            ? "Storage is unavailable. Check the current state before trying again."
            : "This action is no longer available. Check the current policy and try again.",
          rows: [[button("Home", home())]],
        } satisfies Page
      })),
      Effect.withSpan("controller.interaction", { attributes: { updateId: ctx.update.update_id } }),
    )))
    const latest = await run(registry.member(actor))
    if (latest?.revision !== member.revision || latest.role !== role) return false
    if (screen.picker && role !== "owner") return false
    if (screen.picker?.kind === "bot" && !bot.botInfo.can_manage_bots) {
      const retry = Effect.gen(function* () {
        if ((yield* registry.member(actor))?.role !== "owner") return yield* home()
        const refreshed = yield* Effect.promise(() => bot.api.getMe().catch(() => undefined))
        if (refreshed) bot.botInfo = refreshed
        return screen
      })
      return render(ctx, Effect.succeed({
        text: "Enable bot management for this controller in @BotFather, then tap Check again. You can also connect an existing bot.",
        rows: [
          [button("Check again", retry)],
          [button("‹ Back", screen.picker.cancel)],
        ],
      }))
    }
    const available = widgetState(screen, previous?.widget?.escape)
    const widget = widgets ? available : undefined
    const tool = widget ? undefined : screen.tool
    const toolId = crypto.randomUUID()
    const labels = {
      permissions: "Edit permissions in Mini App",
      activity: "Filter activity in Mini App",
      simulator: "Open request simulator",
    }
    const rows = screen.rows.map((row) => row.map((entry) => ({ ...entry, nonce: opaqueId() })))
    if (available && !widgets && screen.widgetButton) {
      rows.push([{ ...button(screen.widgetButton, Effect.succeed(screen)), openWidget: true, nonce: opaqueId() }])
    }
    const state: Session = {
      messageId: 0,
      revision: member.revision,
      role,
      picker: screen.picker && selection(screen.picker),
      expires: await run(Clock.currentTimeMillis) + ttl,
      widget,
      rows: widget ? [[{ ...button("Keyboard view", Effect.succeed(screen)), nonce: widget.escape }]] : rows,
      input: widget ? undefined : screen.input,
      protectedText: !!screen.code || !!screen.sensitive,
      copy: screen.code,
      miniApp: tool ? {
        text: labels[tool.purpose], url: publicOrigin + "/miniapp/" + tool.purpose + "/" + toolId,
      } : screen.miniApp,
      example: screen.example,
      command: screen.command && screen.command.length <= 256 ? screen.command : undefined,
    }
    sessions.set(actor, state)
    const entities = controllerEntities(screen.text, screen.example)
    let text = screen.text
    if (screen.command) {
      entities.push({ type: "pre", language: "bash", offset: text.length + 2, length: screen.command.length })
      text += "\n\n" + screen.command
    }
    if (state.copy) {
      const code = Redacted.value(state.copy)
      entities.push({ type: "code", offset: text.length + 2, length: code.length })
      text += "\n\n" + code
    }
    const options = { reply_markup: menu, link_preview_options: { is_disabled: true }, entities }
    // Telegram cannot change content protection when editing a message.
    const protectedText = state.protectedText
    const wasProtected = previous?.protectedText ?? false
    try {
      if (widget) {
        try {
          if (previous && ctx.widgetQuery?.message_id) {
            await ctx.api.editMessageWidgetData(Number(actor), ctx.widgetQuery.message_id, { chat_data: widget.data })
            state.messageId = ctx.widgetQuery.message_id
          } else {
            const message = await ctx.api.sendWidget(Number(actor), widgetHtml, {
              chat_data: widget.data, allow_queries: true, protect_content: true,
              caption: "Notification gateway · Use Keyboard view for full details and controls.",
              reply_markup: menu,
            })
            state.messageId = message.message_id
          }
          return true
        } catch {
          // Never replay the step to recover from a Telegram rendering failure.
          return await render(ctx, Effect.succeed({
            ...screen, text: "Widget unavailable. Continue with the keyboard.\n\n" + screen.text,
          }), false, previous)
        }
      } else if (state.picker) {
        const prompt = await ctx.reply(text, { reply_markup: state.picker.keyboard, entities })
        state.messageId = prompt.message_id
      } else if (ctx.callbackQuery?.message && !previous?.widget && wasProtected === protectedText) {
        await ctx.editMessageText(text, options)
        state.messageId = ctx.callbackQuery.message.message_id
      } else {
        const message = await ctx.reply(text, { ...options, protect_content: protectedText })
        state.messageId = message.message_id
        if (wasProtected && ctx.callbackQuery?.message) await ctx.deleteMessage().catch(() => undefined)
      }
      if (tool && sessions.get(actor) === state) {
        registry.toolSessions.set(actor, { tool, id: toolId, expires: state.expires, role, revision: member.revision })
      }
      return false
    } finally {
      if (state.copy) state.copy = null
      // A prompt that failed to render must not consume the next chat message.
      if (!state.messageId && sessions.get(actor) === state) closeSession(actor)
    }
  }

  bot.use(menu)
  bot.on("widget_query", async (ctx) => {
    const query = ctx.widgetQuery
    const actor = String(query.from.id)
    const active = sessions.get(actor)
    const widget = active?.widget
    const action = widget?.actions.get(query.data)
    const answer = (data: string) => ctx.answerWidgetQuery({ data }).catch(() => undefined)
    if (!active || !widget || !action || !active.messageId || query.message_id !== active.messageId ||
      query.inline_message_id !== undefined || query.widget_id !== undefined || query.type?.type !== "data") {
      await answer("expired")
      return
    }
    closeSession(actor)
    // Answer within Telegram's window even if a message edit is slow.
    let pending = true
    const timer = setTimeout(() => {
      pending = false
      void answer("waiting")
    }, 5_000)
    let result = "expired"
    try {
      result = await render(ctx, action.next, true, active) ? "updated" : "chat"
    } finally {
      clearTimeout(timer)
      if (pending) await answer(result)
    }
  })
  bot.command(["start", "cancel", "widget"], async (ctx) => {
    const actor = String(ctx.from?.id)
    const previous = sessions.get(actor)
    closeSession(actor)
    if (previous?.picker) await ctx.reply("Selection closed.", { reply_markup: { remove_keyboard: true } })
    await render(ctx, home(), ctx.hasCommand("widget"))
  })
  bot.on("message", async (ctx, next) => {
    const actor = String(ctx.from.id)
    const session = sessions.get(actor)
    if (!session?.picker) return next()
    if (session.role !== "owner") return
    const step = resolveSelection(ctx, session.picker, session.messageId)
    if (!step) return
    closeSession(actor)
    await ctx.reply("Selection closed.", { reply_markup: { remove_keyboard: true } })
    await render(ctx, step)
  })
  bot.on("message:text", async (ctx) => {
    const actor = String(ctx.from.id)
    const state = sessions.get(actor)
    if (!state?.input || !state.messageId || ctx.message.message_id <= state.messageId) return
    closeSession(actor)
    await render(ctx, state.input(ctx.message.text.trim()))
  })
  bot.on("callback_query", async (ctx) => {
    await ctx.answerCallbackQuery({ text: outdated })
  })
  return bot
})

class ControllerFailure extends Schema.TaggedError<ControllerFailure>()("ControllerFailure", {
  waitSeconds: Schema.Number,
  conflict: Schema.Boolean,
}) {}

// The Node build of grammY declares the abort-controller polyfill type, but
// accepts a native signal at runtime and only uses its standard abort event.
type GrammySignal = NonNullable<Parameters<Bot["api"]["getMe"]>[0]>
export const grammySignal = (signal: AbortSignal) => signal as unknown as GrammySignal
const validDelay = Schema.is(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 86_400 })))

function call<A>(request: (signal: GrammySignal) => Promise<A>) {
  return Effect.tryPromise({
    try: (signal) => request(grammySignal(signal)),
    catch: (error) => {
      const delay = error instanceof GrammyError ? error.parameters.retry_after : undefined
      return new ControllerFailure({
        waitSeconds: validDelay(delay) ? delay : 5,
        conflict: error instanceof GrammyError && error.error_code === 409,
      })
    },
  })
}

// Let the Effect scope own the only poll loop. Interrupting it cancels the current
// getUpdates call. A Telegram outage must never tear down the gateway's HTTP layer.
export const pollController = Effect.fn("controller.poll")(function* (bot: Bot) {
  const retry = (error: ControllerFailure) => Effect.gen(function* () {
    yield* Effect.logWarning(error.conflict
      ? "Controller polling conflict. Check for an existing webhook or another poller."
      : "Controller polling unavailable").pipe(
      Effect.annotateLogs({ retryAfter: error.waitSeconds }),
    )
    yield* Effect.sleep(`${error.waitSeconds} seconds`)
  })

  let offset = 0
  let ready = false
  while (true) {
    if (!ready) {
      const initialized = yield* call(async (signal) => {
        bot.botInfo = await bot.api.getMe(signal)
        return true
      }).pipe(Effect.catch((error) => retry(error).pipe(Effect.as(false))))
      if (!initialized) continue
      ready = true
      yield* Effect.logInfo("Controller polling started")
    }
    const updates = yield* call((signal) => bot.api.getUpdates({
      offset, timeout: 25, allowed_updates: ["message", "callback_query", "widget_query"],
    }, signal)).pipe(Effect.catch((error) => retry(error).pipe(Effect.as([]))))
    for (const update of updates) {
      yield* call(() => bot.handleUpdate(update)).pipe(
        Effect.catch(() => Effect.logWarning("Controller update failed").pipe(
          Effect.annotateLogs({ updateId: update.update_id }),
        )),
      )
      offset = update.update_id + 1
    }
  }
})

export const makeController = Effect.gen(function* () {
  const settings = yield* Settings
  const controller = new Bot(Redacted.value(settings.controllerToken), {
    client: { timeoutSeconds: 35, sensitiveLogs: false, baseFetchConfig: { redirect: "error" } },
  })
  return yield* wireController(controller)
})

export const ControllerLive = Layer.effectDiscard(Effect.gen(function* () {
  yield* pollController(yield* makeController).pipe(Effect.forkScoped)
}))
