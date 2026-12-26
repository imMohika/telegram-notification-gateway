import { expect, test } from "bun:test"
import { chmod, writeFile } from "node:fs/promises"
import { join } from "node:path"
import SwaggerParser from "@apidevtools/swagger-parser"
import { Effect } from "effect"
import { serialized } from "../scripts/openapi.ts"
import { methods } from "../src/services/contracts.ts"
import { fixture, fixtureTokens, provision } from "./http.fixture.ts"

const examples = "skills/telegram-notification-gateway/examples/"
test("the published OpenAPI contract is valid, reproducible and exposes each method through both transports", async () => {
  const file = await Bun.file("openapi.json").text()
  expect(file === serialized).toBeTrue()
  const contract = await SwaggerParser.validate("openapi.json", { resolve: { external: false } })
  for (const method of methods) {
    for (const prefix of ["", "/r/{relayKey}"]) {
      const route = contract.paths?.[prefix + "/bot{token}/" + method]
      expect(Boolean(route?.post && route.get)).toBeTrue()
    }
  }
})

test("both integration examples run the checked-in helper with quoted deployment metadata", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    const { virtual, relay } = yield* provision(fx)
    const curl = Bun.which("curl")
    if (!curl || !Bun.which("jq") || !Bun.which("bash")) throw new Error("Install bash, curl and jq for the CI fixture")
    // Only the test adapter rewrites the fixed synthetic HTTPS origin to our
    // loopback fixture. The example itself never accepts HTTP or disables TLS.
    const adapter = join(fx.directory, "curl")
    yield* Effect.promise(async () => {
      await writeFile(adapter, `#!/usr/bin/env bash
set +x
set -euo pipefail
[[ "$1" == -q && "$2" == --config && "$3" == - && "$4" == --proto && "$5" == '=https' ]] || exit 3
shift 5
sed "s|^url = \\"https://gateway.invalid/|url = \\"$LOCAL_ORIGIN/|" | "$CURL_BIN" -q --config - --proto '=http' "$@"
`)
      await chmod(adapter, 0o700)
    })
    const label = 'branch "x"\\\nInjected: `echo injected` $(echo hi)\n\' ; 🚀'
    const gh = Bun.YAML.parse(yield* Effect.promise(() => Bun.file(examples + "github-actions.yml").text())) as {
      jobs: { notify: { steps: { run?: string }[] } }
    }
    const gl = Bun.YAML.parse(yield* Effect.promise(() => Bun.file(examples + "gitlab-ci.yml").text())) as {
      deploy: { after_script: string[] }
    }
    const run = Effect.fnUntraced(function* (command: string, env: Record<string, string>, success: boolean) {
      const { exitCode, stdout, stderr } = yield* Effect.promise(() => {
        const child = Bun.spawn(["bash", "-ec", command], {
          env: { PATH: fx.directory + ":" + process.env.PATH, CURL_BIN: curl, LOCAL_ORIGIN: fx.origin,
            TELEGRAM_API_ROOT: "https://gateway.invalid", TELEGRAM_TOKEN: virtual, TELEGRAM_CHAT_ID: "-10012345",
            TNG_EVENT_ID: "ci-1", DEPLOY_LABEL: label, ...env },
          stdout: "pipe", stderr: "pipe",
        })
        return Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
          .then(([exitCode, stdout, stderr]) => ({ exitCode, stdout, stderr }))
      })
      for (const secret of [label, virtual, relay, fixtureTokens.keyed, "gateway.invalid", "Deployment "]) {
        expect((stdout + stderr).includes(secret)).toBeFalse()
      }
      expect(exitCode === 0).toBe(success)
    })
    const github = gh.jobs.notify.steps.find((step) => step.run)?.run!
    yield* run(github, { DEPLOY_STATUS: "success" }, true)
    yield* run(github, { DEPLOY_STATUS: "success" }, true)
    expect(fx.upstream.calls).toBe(4)
    yield* run(gl.deploy.after_script[0]!, { CI_JOB_STATUS: "failed", CI_PROJECT_ID: "1", CI_JOB_ID: "2",
      CI_COMMIT_REF_NAME: label, CI_PROJECT_PATH: "org/test", TELEGRAM_TOKEN: fixtureTokens.keyed, TELEGRAM_RELAY_KEY: relay }, true)
    expect(fx.upstream.calls).toBe(5)
    yield* run(github, { DEPLOY_STATUS: "failure", TELEGRAM_CHAT_ID: "-8888" }, false)
    yield* run(github, { DEPLOY_STATUS: "failure", TELEGRAM_API_ROOT: "http://gateway.invalid" }, false)
    yield* run(github, { DEPLOY_STATUS: "failure", TELEGRAM_TOKEN: virtual + "\noutput = bad" }, false)
    expect(fx.upstream.calls).toBe(5)
    expect(fx.logs.join("").includes(label)).toBeFalse()
  }))), 15_000)
