// FILE: deterministic-checks.mjs
// Purpose: Job DETERMINISTICO da esteira de review (job `deterministico` em
//          pr-review.yml): preflight fail-loud, formato do contrato do corpo,
//          escopo declarado x diff, arquivos sensiveis, fmt/lint/typecheck e
//          testes focados re-executados. Zero agente/modelo/credencial de IA.
//          Todo resultado vira check `esteira/deterministico` no PR; falha
//          deterministica impede o juiz de ser chamado (needs no workflow).
// Layer: Skill helper (pipeline-reviewer) — executado pelo runner Gitea.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";

const ENV = process.env;
const REQUIRED_SECTIONS = ["Resumo", "Critérios atendidos", "Testes", "Arquivos", "Ressalvas"];

// ---------------------------------------------------------------- utilidades

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncate(text, max) {
  const value = String(text ?? "");
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function envNumber(name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = ENV[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

// ------------------------------------------------------------- parser do corpo

/** Fatia o corpo em secoes por heading `## X` (primeira ocorrencia; heading repetido vira conteudo). */
export function splitSections(body) {
  const sections = {};
  let current = null;
  for (const line of String(body ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")) {
    const heading = /^##\s+(.+?)\s*$/.exec(line.trim());
    if (heading && !(heading[1] in sections)) {
      current = heading[1];
      if (!(current in sections)) sections[current] = [];
      continue;
    }
    if (current) sections[current].push(line);
  }
  const out = {};
  for (const [name, lines] of Object.entries(sections)) out[name] = lines.join("\n").trim();
  return out;
}

/** Formato do contrato (SKILL do executor §6): secoes presentes, >=1 criterio [x], nenhum [ ], Testes com comando. */
export function checkBodyFormat(body) {
  const sections = splitSections(body);
  const failures = [];
  for (const name of REQUIRED_SECTIONS) {
    if (!(name in sections)) failures.push(`seção ausente: ${name}`);
  }
  const criteriaText = sections["Critérios atendidos"] ?? "";
  // Linhas - [x] / - [ ] (tolerando *, num.) sem depender de regex de checkbox do markdown.
  const checked = criteriaText
    .split("\n")
    .filter((line) => /^\s*(?:[-*+]|\d+\.)\s*\[x\]/i.test(line));
  const pending = criteriaText
    .split("\n")
    .filter((line) => /^\s*(?:[-*+]|\d+\.)\s*\[\s\]/.test(line));
  if (checked.length === 0)
    failures.push("nenhum critério marcado [x] na seção Critérios atendidos");
  if (pending.length > 0)
    failures.push(`critério [ ] pendente: ${truncate(pending[0].trim(), 80)}`);
  const testsText = sections["Testes"] ?? "";
  if (testsText.trim() === "") failures.push("seção Testes vazia");
  else if (
    !(
      /vitest|bun\s+run\s+test|npm\s+test|pnpm\s+test|node\s+--test|pytest|go\s+test|cargo\s+test/.test(
        testsText,
      ) || /`[^`]+`/.test(testsText)
    )
  ) {
    failures.push("seção Testes sem comando reconhecível");
  }
  return failures;
}

/** Arquivos declarados na secao Arquivos: tokens caminho com `/` ou extensao conhecida; normaliza `./`, crases e pontuacao final. */
export function parseDeclaredFiles(sectionText) {
  const declared = new Set();
  for (const rawToken of String(sectionText ?? "").split(/[\s,;]+/)) {
    const token = rawToken.replace(/^[`"'(\[]+/, "").replace(/[`"'.,;:)\]]+$/g, "");
    if (!token.includes("/") && !/\.[a-z0-9]{1,12}$/i.test(token)) continue;
    if (/^https?:\/\//.test(token)) continue;
    if (/[<>*?\[\]]/.test(token)) continue;
    const normalized = token.replace(/^\.\//, "");
    if (normalized) declared.add(normalized);
  }
  return declared;
}

export function checkScope(declared, diffFiles) {
  const undeclared = diffFiles.filter((file) => !declared.has(file));
  return undeclared.map((file) => `arquivo fora do escopo declarado: ${file}`);
}

// ------------------------------------------------------ arquivos sensiveis/scan

export function isSensitivePath(file) {
  const base = file.split("/").pop() ?? "";
  if (/^\.env($|\.)/.test(base)) return true;
  if (/^\.(\d+)?\.env/.test(base)) return true;
  if (base === ".git-credentials") return true;
  if (/\.pem$|\.key$|\.p12$|\.pfx$|\.keystore$/.test(base)) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)(\.|$)/.test(base)) return true;
  if (/(^|\/)secrets?\//.test(file) || /(^|\/)credentials?\//.test(file)) return true;
  if (/(^|\/)certs?\//.test(file)) return true;
  if (/(^|\/)migrations?\//.test(file) && /\.(sql|ts|js|mjs)$/.test(file)) return true;
  return false;
}

export function scanSecretsInDiff(diffText) {
  const hits = [];
  const patterns = [
    { name: "sk-ant-", re: /sk-ant-[A-Za-z0-9_-]{8,}/ },
    { name: "Bearer token literal", re: /Bearer\s+[A-Za-z0-9_\-.~+/=]{16,}/ },
    {
      name: "token literal (token=...)",
      re: /\btoken\s*=\s*["'][^"'\s]{12,}["']|\bAPI_KEY\s*=\s*["'][^"'\s]{12,}["']|\bapi[_-]?key\s*[:=]\s*["'][^"'\s]{12,}["']/i,
    },
    { name: "private key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
    { name: "AWS access key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  ];
  let currentFile = "";
  for (const line of String(diffText ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")) {
    if (line.startsWith("+++ ")) {
      const name = line.slice(4).trim().split(/\s+/)[0];
      currentFile = name === "/dev/null" ? "" : name.replace(/^b\//, "");
      continue;
    }
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const content = line.slice(1);
    for (const pattern of patterns) {
      if (pattern.re.test(content)) {
        hits.push(`${pattern.name} em ${currentFile || "diff"}`);
        break;
      }
    }
    if (hits.length >= 5) break;
  }
  return hits;
}

// ------------------------------------------------------------ testes focados

/** Deriva *.test.* irmaos dos fontes tocados (mesma pasta) + os proprios testes tocados; ignora docs/config/scripts de infra (.gitea, scripts/). */
export function deriveFocusedTests(changedFiles, workspaceRoot) {
  const exists = (rel) => existsSync(path.join(workspaceRoot, rel));
  const changed = new Set(changedFiles);
  const discovered = [];
  const seen = new Set();
  const extensions = ["ts", "tsx", "js", "jsx", "mts", "cts", "mjs", "cjs"];
  const ignoredPrefixes = [".gitea/", ".github/", "scripts/", ".wt/"];
  for (const file of changedFiles) {
    if (ignoredPrefixes.some((prefix) => file.startsWith(prefix))) continue;
    const isTest = /\.(test|spec)\.[a-z]+$/i.test(file);
    if (isTest) {
      if (!seen.has(file)) {
        seen.add(file);
        discovered.push(file);
      }
      continue;
    }
    if (!/\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/.test(file)) continue;
    if (/\.d\.ts$/.test(file)) continue;
    const withoutExt = file.replace(/\.[^.]+$/, "");
    const dir = path.dirname(file);
    for (const ext of extensions) {
      for (const infix of ["test", "spec"]) {
        const candidate =
          dir === "."
            ? `${path.basename(withoutExt)}.${infix}.${ext}`
            : `${dir}/${path.basename(withoutExt)}.${infix}.${ext}`;
        if (changed.has(candidate) || exists(candidate)) {
          if (!seen.has(candidate)) {
            seen.add(candidate);
            discovered.push(candidate);
          }
        }
      }
    }
  }
  return discovered;
}

export function checkFocusedTestCoverage(changedFiles, discovered) {
  if (discovered.length > 0) return [];
  const hasSourceChange = changedFiles.some(
    (file) =>
      /\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/.test(file) &&
      !/\.(test|spec)\.[a-z]+$/i.test(file) &&
      !/\.d\.ts$/.test(file) &&
      !file.startsWith(".gitea/") &&
      !file.startsWith(".github/") &&
      !file.startsWith("scripts/") &&
      !file.startsWith(".wt/"),
  );
  if (!hasSourceChange) return [];
  const first = changedFiles.find(
    (file) => /\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/.test(file) && !/\.(test|spec)\./.test(file),
  );
  return [`fonte tocada sem teste descoberto: ${first ?? "?"}`];
}

// ---------------------------------------------------------------- HTTP Gitea

export function httpRetryDelay(attemptIndex, retryDelaysMs) {
  if (retryDelaysMs.length === 0) return 0;
  return retryDelaysMs[Math.min(attemptIndex, retryDelaysMs.length - 1)];
}

function isRetryableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

/** GET/POST com retry (0/5/15/30/60s padrao). 401/403/404 = erro de config imediato (sem retry). */
export async function giteaRequestWithRetry({
  api,
  repo,
  token,
  pathName,
  method = "GET",
  body = undefined,
  retryDelaysMs = [0, 5000, 15000, 30000, 60000],
  fetchImpl = fetch,
  sleepImpl = sleep,
}) {
  let attempts = 0;
  let lastStatus = null;
  let lastError = null;
  for (let attempt = 0; attempt < retryDelaysMs.length; attempt += 1) {
    const delay = httpRetryDelay(attempt, retryDelaysMs);
    if (delay > 0) await sleepImpl(delay);
    attempts = attempt + 1;
    try {
      const response = await fetchImpl(`${api.replace(/\/+$/, "")}/repos/${repo}${pathName}`, {
        method,
        headers: {
          Authorization: `token ${token}`,
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await response.text();
      let parsed = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text;
        }
      }
      lastStatus = response.status;
      lastError = null;
      if (response.ok) return { ok: true, status: response.status, body: parsed, attempts, text };
      if (!isRetryableStatus(response.status)) {
        return {
          ok: false,
          configError: true,
          status: response.status,
          body: parsed,
          attempts,
          text,
        };
      }
      lastError = new Error(`HTTP ${response.status}`);
    } catch (cause) {
      lastStatus = null;
      lastError = cause instanceof Error ? cause : new Error(String(cause));
    }
  }
  return {
    ok: false,
    configError: false,
    status: lastStatus,
    attempts,
    error: lastError ? lastError.message : "sem resposta",
  };
}

async function postStatus({ api, repo, token, sha, state, description, targetUrl }) {
  const result = await giteaRequestWithRetry({
    api,
    repo,
    token,
    pathName: `/statuses/${encodeURIComponent(sha)}`,
    method: "POST",
    body: {
      state,
      context: "esteira/deterministico",
      description: truncate(description, 240),
      target_url: targetUrl,
    },
  });
  return result;
}

// ------------------------------------------------------ config por repo (stack)
//
// `.gitea/esteira.config.json` na BASE (versionado no repo-alvo, gerado pelo
// sync da esteira a partir da deteccao de stack; lido DA BASE via contents, nunca
// do head — anti-tamper igual aos scripts). Forma:
//   { "stack": "npm", "install": "npm ci", "checks": ["lint","typecheck"],
//     "testRunner": "vitest" }
// Sem config (ou config invalida), detecta do workspace do HEAD pelos marcadores
// raiz. Sem marcador detectavel: so os checks mecanicos (formato/escopo/
// sensiveis/segredo) rodam — toolchain pulado COM NOTA, nunca comando inventado.

// `run` = argv apos o binario; `scriptArgs` = nome do script no package.json.
// resolveCheckCommand monta [runner, ...run(nome).slice(1)?] — NAO: monta
// [runner, "run", nome, ...extras]. Manter `run` como o comando completo.
const RUNNERS = {
  bun: { install: ["install", "--frozen-lockfile"], run: (script) => ["run", script] },
  npm: { install: ["ci"], run: (script) => ["run", script] },
  pnpm: { install: ["install", "--frozen-lockfile"], run: (script) => ["run", script] },
  yarn: { install: ["install", "--frozen-lockfile"], run: (script) => ["run", script] },
};

function detectStack(workspace) {
  const has = (name) => existsSync(path.join(workspace, name));
  if (has("bun.lock") || has("bun.lockb")) return "bun";
  if (has("package.json")) {
    if (has("pnpm-lock.yaml")) return "pnpm";
    if (has("yarn.lock")) return "yarn";
    if (has("package-lock.json")) return "npm";
    return null; // package.json sem lockfile: nao inventar instalacao
  }
  if (has("Cargo.toml")) return "rust";
  if (has("go.mod")) return "go";
  if (has("pyproject.toml") || has("requirements.txt")) return "python";
  if (has("Makefile") || has("makefile")) return "make";
  if (has("composer.json")) return "php";
  return null;
}

function readPackageScripts(workspace) {
  try {
    const pkg = JSON.parse(readFileSync(path.join(workspace, "package.json"), "utf8"));
    const scripts = pkg && typeof pkg === "object" ? pkg.scripts : null;
    return scripts && typeof scripts === "object" && !Array.isArray(scripts) ? scripts : {};
  } catch {
    return {};
  }
}

/** Comandos (argv) de um check declarado na config ou detectado: script do package.json OU comando literal. */
function resolveCheckCommand({ runner, declared, scripts }) {
  if (typeof declared === "string" && declared.trim()) {
    const tokens = declared.trim().split(/\s+/);
    if (tokens[0] === runner) return tokens;
    if (Object.hasOwn(scripts, tokens[0])) {
      // [runner] + ["run", nome] + extras — o slice(1) antigo comia o "run"
      // e produzia `npm lint` (Unknown command) em vez de `npm run lint`.
      const key = Object.keys(RUNNERS).find((k) => RUNNERS[k].run === RUNNERS[runner]?.run) ?? runner;
      const runArgv = RUNNERS[key] ? RUNNERS[key].run(tokens[0]) : ["run", tokens[0]];
      return [runner, ...runArgv, ...tokens.slice(1)];
    }
    return tokens;
  }
  if (declared && typeof declared === "object" && typeof declared.script === "string") {
    return resolveCheckCommand({ runner, declared: declared.script, scripts });
  }
  return null;
}

const ESTEIRA_SCRIPTS_REL = "packages/shared/src/skills/pipeline-reviewer/scripts";

/**
 * Os scripts copiados da esteira NAO sao codigo do repo-alvo: sem exclusao, o
 * `eslint .` do repo reprova TODO PR pelos scripts da propria esteira
 * (39 erros no piloto). A exclusao e injetada na invocacao do check via
 * `--ignore-pattern <dir>` (ESLint 9 flat; compativel com o legado) — nunca
 * editando a config do repo. So quando o repo tem config eslint na raiz.
 * Retorna o padrao de ignore ou null.
 */
function esteiraIgnorePattern(workspace) {
  const hasEslint =
    existsSync(path.join(workspace, "eslint.config.js")) ||
    existsSync(path.join(workspace, "eslint.config.mjs")) ||
    existsSync(path.join(workspace, "eslint.config.cjs")) ||
    existsSync(path.join(workspace, ".eslintrc.json")) ||
    existsSync(path.join(workspace, ".eslintrc.js")) ||
    existsSync(path.join(workspace, ".eslintrc.cjs"));
  return hasEslint && existsSync(path.join(workspace, ESTEIRA_SCRIPTS_REL))
    ? ESTEIRA_SCRIPTS_REL
    : null;
}

function isNodeStack(stack) {
  return stack === "bun" || stack === "npm" || stack === "pnpm" || stack === "yarn";
}

// ----------------------------------------------------------------- comandos

function runCommand(command, args, { cwd, timeoutMs = 600_000, env = ENV } = {}) {
  try {
    const out = execFileSync(command, args, {
      cwd,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 100 * 1024 * 1024,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, output: out ?? "" };
  } catch (cause) {
    const output = [cause.stdout?.toString() ?? "", cause.stderr?.toString() ?? ""]
      .join("\n")
      .trim();
    return {
      ok: false,
      code: typeof cause.status === "number" ? cause.status : null,
      timedOut:
        cause.code === "ETIMEDOUT" ||
        cause.signal === "SIGTERM" ||
        (typeof cause.status === "number" && cause.status === 124),
      output,
      message: cause.message,
    };
  }
}

function commandExists(name) {
  // `command` e builtin do shell, nao executavel: execFileSync("command",...)
  // falha sempre. Resolve via PATH (PATH vazio -> tenta os dirs padrao).
  const dirs = (ENV.PATH ?? "")
    .split(":")
    .filter(Boolean)
    .concat(["/usr/local/bin", "/usr/bin", "/bin"]);
  for (const dir of dirs) {
    if (existsSync(path.join(dir, name))) return true;
  }
  return false;
}

function resolveBun() {
  if (ENV.BUN_PATH && existsSync(ENV.BUN_PATH)) return ENV.BUN_PATH;
  if (commandExists("bun")) return "bun";
  const home = ENV.HOME ?? "";
  const candidate = path.join(home, ".bun", "bin", "bun");
  if (home && existsSync(candidate)) return candidate;
  return null;
}

function resolveNodeBin(env = ENV) {
  // Node >=22 se disponivel no runner (contrato do executor SKILL:62-69); senao, o PATH atual.
  const candidates = [
    env.NODE22_BIN,
    "/opt/node-v22.23.3-linux-x64/bin/node",
    "/opt/node22/bin/node",
    "/usr/local/bin/node",
    "/usr/bin/node",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate.includes("/") && existsSync(candidate)) return candidate;
    if (!candidate.includes("/") && commandExists(candidate)) return candidate;
  }
  return "node";
}

// ---------------------------------------------------------------------- main

async function main() {
  const api = (ENV.API ?? "").trim();
  const repo = (ENV.REPO ?? "").trim();
  const token = (ENV.REVIEW_TOKEN ?? "").trim();
  const prNumberRaw = (ENV.PR_NUMBER ?? "").trim();
  const eventSha = (ENV.EVENT_SHA ?? "").trim();
  const headShaEnv = (ENV.HEAD_SHA ?? "").trim();
  const workspace = ENV.WORKSPACE_HEAD ?? "";
  const summaryFile = ENV.DETERMINISTIC_SUMMARY_FILE ?? "/tmp/review-out/deterministic-summary.txt";
  const targetUrl =
    api && repo && prNumberRaw
      ? `${api.replace(/\/+$/, "")}/repos/${repo}/pulls/${prNumberRaw}`
      : "";

  const failures = []; // { cls: 'failure'|'error', message }
  let notes = [];
  let headSha = headShaEnv;
  let focusedTests = [];
  let checksOk = [];
  let toolchainRan = [];

  const fail = (message, cls = "failure") => {
    failures.push({ cls, message });
  };
  const postFinal = async () => {
    if (!api || !repo || !token || !headSha) return false;
    if (failures.length === 0) {
      const desc = truncate(
        `${toolchainRan.length ? `${toolchainRan.join(", ")} ok` : "checks mecanicos ok (toolchain pulado)"}; testes focados: ${focusedTests.length ? `${focusedTests.length} passaram` : "pulado (sem fonte/runner)"}`,
        240,
      );
      const result = await postStatus({
        api,
        repo,
        token,
        sha: headSha,
        state: "success",
        description: desc,
        targetUrl,
      });
      return result.ok;
    }
    const first = failures[0];
    const state = first.cls === "error" ? "error" : "failure";
    const desc = truncate(
      failures.length > 1 ? `${first.message} (+${failures.length - 1} outros)` : first.message,
      240,
    );
    const result = await postStatus({
      api,
      repo,
      token,
      sha: headSha,
      state,
      description: desc,
      targetUrl,
    });
    // Juiz nao roda (needs): publica o erro dele best-effort para o PR nao parecer pendurado.
    await giteaRequestWithRetry({
      api,
      repo,
      token,
      pathName: `/statuses/${encodeURIComponent(headSha)}`,
      method: "POST",
      body: {
        state: "error",
        context: "esteira/juiz",
        description: truncate("não executado: determinístico falhou", 240),
        target_url: targetUrl,
      },
    }).catch(() => undefined);
    return result.ok;
  };

  const writeSummary = () => {
    const lines = [];
    lines.push("## Esteira — checks determinísticos");
    lines.push("");
    if (failures.length === 0) {
      if (toolchainRan.length > 0) {
        for (const label of toolchainRan) lines.push(`- ${label} — ok`);
      } else {
        lines.push("- toolchain — pulado (sem marcador/config; checks mecânicos apenas)");
      }
      lines.push(
        focusedTests.length > 0
          ? `- testes focados (${focusedTests.length}): ${focusedTests.join(", ")} — passaram`
          : "- testes focados — pulado (diff sem fonte tocada)",
      );
      for (const note of notes) lines.push(`- nota: ${note}`);
      lines.push("");
      lines.push("Veredito do juiz (esteira/juiz) é separado e depende destes checks.");
    } else {
      lines.push("Falhas (o juiz não é chamado):");
      for (const failure of failures) lines.push(`- ${failure.message}`);
      for (const note of notes) lines.push(`- nota: ${note}`);
    }
    const text = `${lines.join("\n")}\n`;
    if (summaryFile) {
      try {
        mkdirSync(path.dirname(summaryFile), { recursive: true });
        writeFileSync(summaryFile, text, "utf8");
      } catch {
        /* resumo vai para o log mesmo se o arquivo falhar */
      }
    }
    return text;
  };

  try {
    // ---------- preflight ----------
    if (!token) fail("REVIEW_TOKEN ausente (configuração da esteira)", "error");
    if (!api || !repo) fail("API/REPO ausentes no ambiente (configuração da esteira)", "error");
    if (!/^\d+$/.test(prNumberRaw))
      fail(`PR_NUMBER inválido: ${prNumberRaw || "(vazio)"}`, "error");
    if (!/^[0-9a-f]{40}$/i.test(eventSha)) fail("EVENT_SHA inválido ou ausente", "error");
    if (failures.length > 0) throw new Error("preflight");
    const prNumber = Number(prNumberRaw);

    const prResult = await giteaRequestWithRetry({
      api,
      repo,
      token,
      pathName: `/pulls/${prNumber}`,
    });
    if (!prResult.ok) {
      if (prResult.configError) {
        fail(
          `API recusou o acesso ao PR com HTTP ${prResult.status} (token/configuração)`,
          "error",
        );
      } else {
        fail(
          `API indisponível após ${prResult.attempts} tentativas (${prResult.error ?? prResult.status})`,
          "error",
        );
      }
      throw new Error("preflight-pr");
    }
    const pr = prResult.body ?? {};
    headSha = typeof pr.head?.sha === "string" ? pr.head.sha : "";
    if (!/^[0-9a-f]{40}$/i.test(headSha))
      fail("head.sha ausente na resposta da API do PR", "error");
    else if (eventSha && headSha.toLowerCase() !== eventSha.toLowerCase()) {
      fail("head.sha divergiu do SHA do evento (PR mudou durante a esteira)", "error");
    }
    if (failures.length > 0) throw new Error("preflight-head");

    const filesResult = await giteaRequestWithRetry({
      api,
      repo,
      token,
      pathName: `/pulls/${prNumber}/files?limit=1000`,
    });
    if (!filesResult.ok) {
      if (filesResult.configError)
        fail(
          `API recusou a lista de arquivos com HTTP ${filesResult.status} (token/configuração)`,
          "error",
        );
      else
        fail(
          `API indisponível ao listar arquivos após ${filesResult.attempts} tentativas`,
          "error",
        );
      throw new Error("preflight-files");
    }
    const diffFiles = (Array.isArray(filesResult.body) ? filesResult.body : [])
      .map((item) => (typeof item?.filename === "string" ? item.filename : null))
      .filter(Boolean);
    if (diffFiles.length === 0) {
      fail("diff vazio: nenhum arquivo no PR", "failure");
      throw new Error("preflight-diff");
    }

    if (!workspace || !existsSync(workspace)) {
      fail("workspace do HEAD ausente ou não montado pelo workflow", "error");
      throw new Error("preflight-workspace");
    }
    // HEAD do checkout == head.sha (assert do fetch manual do workflow; sem assert, revisa arvore errada).
    const headCheck = runCommand("git", ["rev-parse", "HEAD"], {
      cwd: workspace,
      timeoutMs: 30_000,
    });
    const checkedOutHead = headCheck.ok ? headCheck.output.trim().split("\n")[0].trim() : "";
    if (!checkedOutHead || checkedOutHead.toLowerCase() !== headSha.toLowerCase()) {
      fail(
        `checkout do HEAD divergiu: esperado ${headSha}, obtido ${checkedOutHead || "(erro git)"}`,
        "error",
      );
      throw new Error("preflight-headcheckout");
    }

    const diffResult = await giteaRequestWithRetry({
      api,
      repo,
      token,
      pathName: `/pulls/${prNumber}.diff`,
      retryDelaysMs: [0, 5000, 15000, 30000, 60000],
    });
    // A API .diff retorna texto (nao JSON): usa o texto cru quando disponivel.
    let diffText = "";
    if (diffResult.ok) {
      diffText = typeof diffResult.body === "string" ? diffResult.body : (diffResult.text ?? "");
    } else if (diffResult.configError) {
      fail(
        `API recusou o download do diff com HTTP ${diffResult.status} (token/configuração)`,
        "error",
      );
      throw new Error("preflight-diff-download");
    } else {
      // Fallback: `git show` do head no workspace (cobertura para falha transitoria da rota .diff).
      const gitShow = runCommand("git", ["show", "--format=", "--no-color", headSha], {
        cwd: workspace,
        timeoutMs: 120_000,
      });
      diffText = gitShow.ok ? gitShow.output : "";
      if (!diffText) {
        fail(`API indisponível ao baixar o diff após ${diffResult.attempts} tentativas`, "error");
        throw new Error("preflight-diff-download2");
      }
      notes.push("diff obtido via git show (rota .diff indisponível)");
    }
    if (!diffText || diffText.trim() === "") {
      fail("diff vazio", "failure");
      throw new Error("preflight-diff-empty");
    }

    // ---------- formato do corpo ----------
    const body = typeof pr.body === "string" ? pr.body : "";
    for (const message of checkBodyFormat(body)) fail(message);
    const sections = splitSections(body);
    const declared = parseDeclaredFiles(sections["Arquivos"] ?? "");
    if (declared.size === 0 && diffFiles.length > 0) {
      // Sem secao Arquivos parseavel, o escopo declarado nao existe — o formato ja reprovou acima;
      // nao duplica com N failures de escopo.
      notes.push("seção Arquivos sem caminhos parseáveis — escopo declarado vazio");
    } else {
      for (const message of checkScope(declared, diffFiles)) fail(message);
    }

    // ---------- sensiveis + varredura ----------
    for (const file of diffFiles) {
      if (isSensitivePath(file)) fail(`arquivo sensível tocado: ${file}`);
    }
    for (const hit of scanSecretsInDiff(diffText)) {
      fail(`segredo provável no diff: ${hit}`);
    }

    // ---------- toolchain (por stack: config DA BASE, senao marcadores do workspace) ----------
    // Anti-tamper: `.gitea/esteira.config.json` vem DA BASE — o workflow baixa o
    // arquivo da branch base via contents API para ESTEIRA_CONFIG_FILE antes de
    // rodar este script (nunca do checkout do HEAD: um PR nao pode afrouxar os
    // proprios checks editando a config no head). Sem o arquivo (repo sem a
    // config versionada), cai para a deteccao por marcadores no workspace do
    // HEAD (lockfiles/scripts sao fatos do repo, nao comandos declarados).
    let esteiraConfig = null;
    const configFileEnv = (ENV.ESTEIRA_CONFIG_FILE ?? "").trim();
    if (configFileEnv && existsSync(configFileEnv)) {
      try {
        const parsed = JSON.parse(readFileSync(configFileEnv, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) esteiraConfig = parsed;
      } catch {
        notes.push("esteira.config.json da base inválido — usando detecção por marcadores");
      }
    }
    const stack = (typeof esteiraConfig?.stack === "string" ? esteiraConfig.stack : null) || detectStack(workspace);
    const nodeBin = resolveNodeBin();
    const nodeCheck = runCommand(nodeBin, ["--version"], { cwd: workspace, timeoutMs: 30_000 });
    const nodeVersion = nodeCheck.ok ? nodeCheck.output.trim() : "";
    const nodeMajor = Number(/^v(\d+)/.exec(nodeVersion)?.[1] ?? NaN);
    if (!nodeCheck.ok || !Number.isFinite(nodeMajor) || nodeMajor < 22) {
      notes.push(
        `node >=22 não encontrado (obtido: ${nodeVersion || "erro"}); vitest roda com o node disponível`,
      );
    }

    // Binario do runner da stack: bun so e exigido quando a stack e bun.
    // Stack sem runner no runner (rust/python/go/make/php ou bundle node ausente)
    // => checks mecanicos apenas + nota, NUNCA reprovacao por toolchain ausente.
    let runnerBin = null;
    let runnerLabel = null;
    if (isNodeStack(stack)) {
      if (stack === "bun") {
        const bun = resolveBun();
        if (bun) {
          runnerBin = bun;
          runnerLabel = "bun";
        } else {
          notes.push("toolchain pulado: stack bun mas bun ausente no runner (checks mecânicos apenas)");
        }
      } else if (commandExists(stack)) {
        runnerBin = stack;
        runnerLabel = stack;
      } else {
        notes.push(`toolchain pulado: runner ${stack} ausente no runner (checks mecânicos apenas)`);
      }
    } else if (stack) {
      notes.push(
        `toolchain pulado: stack ${stack} sem runner garantido no runner da esteira (checks mecânicos apenas)`,
      );
    } else {
      notes.push("toolchain pulado: sem marcador de stack no repo (checks mecânicos apenas)");
    }

    if (runnerBin && failures.length === 0) {
      // ---------- install + checks declarados ----------
      // Preflight de instalacao: sem deps, lint/typecheck nao rodam. Falha = erro de infra (retry do runner), nao do PR.
      const scripts = readPackageScripts(workspace);
      const lockedInstall = RUNNERS[stack].install;
      const declaredInstall =
        typeof esteiraConfig?.install === "string" && esteiraConfig.install.trim()
          ? esteiraConfig.install.trim().split(/\s+/)
          : null;
      const [installBin, ...installArgs] =
        declaredInstall && declaredInstall[0] === runnerBin
          ? declaredInstall
          : [runnerBin, ...lockedInstall];
      const install = runCommand(installBin, installArgs, { cwd: workspace, timeoutMs: 600_000 });
      if (!install.ok) {
        const tail = truncate(
          (install.output || install.message || "").split("\n").filter(Boolean).slice(-2).join(" "),
          200,
        );
        fail(`${runnerLabel} install falhou (infra/deps): ${tail}`, "error");
      } else {
        // Checks: config da base manda; sem config, defaults historicos SO
        // quando o script existe no package.json (nunca script inventado).
        let checkSpecs;
        if (Array.isArray(esteiraConfig?.checks) && esteiraConfig.checks.length > 0) {
          checkSpecs = esteiraConfig.checks;
        } else {
          checkSpecs = ["fmt:check", "lint", "typecheck"].filter((s) => Object.hasOwn(scripts, s));
        }
        const stepTimeout =
          envNumber("DETERMINISTIC_CHECK_TIMEOUT_SECONDS", 600, { min: 30, max: 3600 }) * 1000;
        // Scripts da propria esteira fora dos checks do repo (ver esteiraIgnorePattern).
        const esteiraIgnore = esteiraIgnorePattern(workspace);
        for (const spec of checkSpecs) {
          let argv = resolveCheckCommand({ runner: runnerBin, declared: spec, scripts });
          if (!argv) {
            notes.push(`check pulado (não declarado no package.json): ${JSON.stringify(spec)}`);
            continue;
          }
          const label =
            typeof spec === "string" ? spec : typeof spec?.label === "string" ? spec.label : argv.join(" ");
          // `npm run lint -- --ignore-pattern <dir>`: injeta a exclusao dos
          // scripts da esteira sem tocar na config do repo.
          if (esteiraIgnore && (label === "lint" || argv.includes("lint"))) {
            const dashdash = argv.indexOf("--");
            argv =
              dashdash >= 0
                ? [...argv.slice(0, dashdash + 1), "--ignore-pattern", esteiraIgnore, ...argv.slice(dashdash + 1)]
                : [...argv, "--", "--ignore-pattern", esteiraIgnore];
          }
          const result = runCommand(argv[0], argv.slice(1), { cwd: workspace, timeoutMs: stepTimeout });
          if (result.ok) {
            checksOk.push(label);
            toolchainRan.push(label);
          } else if (result.timedOut) {
            fail(`${label} excedeu o timeout (infra)`, "error");
          } else {
            // Cauda do output na mensagem: sem ela, "falhou (exit 1)" nao
            // diagnostica nada no log do runner (licao do piloto 13/12).
            const tail = truncate(
              String(result.output ?? "")
                .split("\n")
                .filter(Boolean)
                .slice(-2)
                .join(" | "),
              120,
            );
            fail(`${label} falhou (exit ${result.code ?? "?"}): ${tail}`);
          }
        }
      }
    }

    if (runnerBin && failures.length === 0) {
      // ---------- testes focados ----------
      focusedTests = deriveFocusedTests(diffFiles, workspace);
      const coverageFailures = checkFocusedTestCoverage(diffFiles, focusedTests);
      for (const message of coverageFailures) fail(message);
      if (coverageFailures.length === 0 && focusedTests.length > 0) {
        // Runner de testes: config da base manda (`testRunner`); sem ela, vitest
        // quando o binario existe pos-install (comportamento historico do synara).
        const declaredRunner =
          typeof esteiraConfig?.testRunner === "string" ? esteiraConfig.testRunner.trim() : "";
        const testTimeout =
          envNumber("DETERMINISTIC_TEST_TIMEOUT_SECONDS", 900, { min: 30, max: 3600 }) * 1000;
        const vitestBin = path.join(workspace, "node_modules", ".bin", "vitest");
        if (declaredRunner === "vitest" || (!declaredRunner && existsSync(vitestBin))) {
          if (!existsSync(vitestBin)) {
            fail("vitest ausente após install (infra/deps)", "error");
          } else {
            const vitestEnv = { ...ENV, PATH: `${path.dirname(nodeBin)}:${ENV.PATH ?? ""}` };
            const result = runCommand(nodeBin, [vitestBin, "run", ...focusedTests], {
              cwd: workspace,
              timeoutMs: testTimeout,
              env: vitestEnv,
            });
            if (result.ok) {
              checksOk.push(`testes focados (${focusedTests.length})`);
            } else if (result.timedOut) {
              fail(`testes focados excederam o timeout (infra): ${focusedTests.join(", ")}`, "error");
            } else {
              fail(
                `testes focados falharam (exit ${result.code ?? "?"}): ${focusedTests.join(", ")}`,
              );
            }
          }
        } else if (declaredRunner) {
          const argv = resolveCheckCommand({
            runner: runnerBin,
            declared: declaredRunner,
            scripts: readPackageScripts(workspace),
          });
          if (!argv) {
            notes.push(`test runner declarado indisponível: ${declaredRunner} (testes focados pulados)`);
          } else {
            const result = runCommand(argv[0], [...argv.slice(1), ...focusedTests], {
              cwd: workspace,
              timeoutMs: testTimeout,
            });
            if (result.ok) checksOk.push(`testes focados (${focusedTests.length})`);
            else if (result.timedOut) fail("testes focados excederam o timeout (infra)", "error");
            else fail(`testes focados falharam (exit ${result.code ?? "?"})`);
          }
        } else {
          notes.push("testes focados pulados: sem runner evidente (vitest ausente e testRunner não declarado)");
        }
      } else if (focusedTests.length === 0 && coverageFailures.length === 0) {
        notes.push("testes focados pulados: diff sem fonte tocada (docs/config)");
      }
    }
  } catch {
    // Erros de preflight ja viraram failures acima; qualquer outra excecao vira erro visivel (nunca verde silencioso).
    if (failures.length === 0) {
      fail("erro interno da esteira determinística (ver log do job)", "error");
    }
  } finally {
    const summary = writeSummary();
    process.stdout.write(`\n${summary}`);
    const posted = await postFinal().catch(() => false);
    if (failures.length > 0) {
      process.stderr.write(
        `deterministic-checks: ${failures.length} falha(s); primeira: ${failures[0].message}\n`,
      );
      process.exit(1);
    }
    if (!posted && api && repo && token && headSha) {
      process.stderr.write(
        "deterministic-checks: checks passaram mas o POST do status falhou após retries\n",
      );
      process.exit(1);
    }
    process.exit(0);
  }
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  main().catch((cause) => {
    process.stderr.write(
      `deterministic-checks: erro fatal: ${cause instanceof Error ? cause.message : String(cause)}\n`,
    );
    process.exit(1);
  });
}
