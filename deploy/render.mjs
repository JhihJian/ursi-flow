#!/usr/bin/env node
// 从 deploy/services.json 读取唯一部署清单，校验一致性并渲染 Caddyfile 与服务单元。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const MANIFEST_PATH = path.join(ROOT, 'deploy/services.json');

function loadManifest() {
  const raw = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
  if (!Array.isArray(raw.services) || raw.services.length === 0) {
    throw new Error('services.json 缺少 services 列表');
  }
  return raw.services;
}

function collectWorkspaceNames() {
  const rootPkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const names = new Set();
  for (const pattern of rootPkg.workspaces || []) {
    if (pattern.endsWith('/*')) {
      const baseDir = path.join(ROOT, pattern.slice(0, -2));
      if (!existsSync(baseDir)) continue;
      // 这里只校验精确列出的 workspace；通配符下的子包按需忽略。
      continue;
    }
    const pkgPath = path.join(ROOT, pattern, 'package.json');
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      if (pkg.name) names.add(pkg.name);
    }
  }
  return names;
}

function resolvePort(svc) {
  return process.env[svc.portVar] || String(svc.defaultPort);
}

function replaceVars(text, vars) {
  return text.replace(/@([A-Z0-9_]+)@/g, (m, key) => (key in vars ? vars[key] : m));
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildVars(services, svc) {
  const vars = {
    ROOT: process.env.ROOT || ROOT,
    NODE: process.env.NODE || 'node',
    CADDY: process.env.CADDY || 'caddy',
    ENTRY_CONFIG: process.env.ENTRY_CONFIG || '',
    URSI_HOME: process.env.URSI_HOME || '',
    SERVICE_PATH: process.env.SERVICE_PATH || '',
    ENTRY_ADDR: process.env.ENTRY_ADDR || ':8095',
    BACKEND_HOST: process.env.BACKEND_HOST || '127.0.0.1',
  };
  for (const s of services) {
    vars[s.portVar] = resolvePort(s);
  }
  if (svc) {
    vars.PORT = resolvePort(svc);
  }
  return vars;
}

function cmdValidate(services) {
  const workspaces = collectWorkspaceNames();
  const seenNames = new Set();
  const seenPorts = new Set();
  const seenRoutes = new Set();

  for (const svc of services) {
    if (seenNames.has(svc.name)) throw new Error(`重复服务名：${svc.name}`);
    seenNames.add(svc.name);

    const port = resolvePort(svc);
    if (seenPorts.has(port)) throw new Error(`端口冲突：${svc.name} 与其他服务共用了 ${port}`);
    seenPorts.add(port);

    if (svc.route?.prefix) {
      if (seenRoutes.has(svc.route.prefix)) throw new Error(`路由前缀冲突：${svc.route.prefix}`);
      seenRoutes.add(svc.route.prefix);
    }

    const cwdPath = svc.cwd ? path.join(ROOT, svc.cwd) : ROOT;
    if (!existsSync(cwdPath)) throw new Error(`${svc.name} 的 cwd 不存在：${cwdPath}`);

    if (svc.build?.workspace && !workspaces.has(svc.build.workspace)) {
      throw new Error(`${svc.name} 引用的 workspace 不在 package.json 中：${svc.build.workspace}`);
    }
    if (svc.build?.cargo && !existsSync(path.join(ROOT, svc.build.cargo))) {
      throw new Error(`${svc.name} 的 Cargo.toml 不存在：${svc.build.cargo}`);
    }
    if (svc.build?.native && !existsSync(path.join(ROOT, svc.build.native, 'package.json'))) {
      throw new Error(`${svc.name} 的 native 模块不存在：${svc.build.native}`);
    }
  }
}

function renderCaddyfile(services) {
  const vars = buildVars(services);
  const blocks = services.map((svc) => {
    const port = resolvePort(svc);
    const upstream = `${vars.BACKEND_HOST}:${port}`;
    const { prefix, mode, from, flush } = svc.route;
    const proxyLine = flush
      ? `\t\treverse_proxy ${upstream} {\n\t\t\tflush_interval -1\n\t\t}`
      : `\t\treverse_proxy ${upstream}`;
    if (mode === 'strip') {
      return `\thandle_path ${prefix} {\n${proxyLine}\n\t}`;
    }
    if (mode === 'replace') {
      return `\thandle ${prefix} {\n\t\turi replace ${from} /api\n${proxyLine}\n\t}`;
    }
    return `\thandle ${prefix} {\n${proxyLine}\n\t}`;
  });

  return `{
\tadmin off
}

${vars.ENTRY_ADDR} {
${blocks.join('\n')}

\theader /assets/* Cache-Control "public, max-age=31536000, immutable"
\theader / Cache-Control "no-cache"

\thandle {
\t\troot * ${vars.ROOT}/apps/shell-web/dist
\t\tencode zstd gzip
\t\ttry_files {path} /index.html
\t\tfile_server
\t}
}
`;
}

function renderPlist({ label, args, cwd, env, logFile }) {
  const argsXml = args.map((a) => `\t\t<string>${escapeXml(a)}</string>`).join('\n');
  const envXml = Object.entries(env)
    .map(([k, v]) => `\t\t<key>${escapeXml(k)}</key>\n\t\t<string>${escapeXml(v)}</string>`)
    .join('\n');
  const cwdXml = cwd ? `\t<key>WorkingDirectory</key>\n\t<string>${escapeXml(cwd)}</string>\n` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${escapeXml(label)}</string>
\t<key>ProgramArguments</key>
\t<array>
${argsXml}
\t</array>
${cwdXml}\t<key>EnvironmentVariables</key>
\t<dict>
${envXml}
\t</dict>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>KeepAlive</key>
\t<true/>
\t<key>ThrottleInterval</key>
\t<integer>2</integer>
\t<key>LimitLoadToSessionType</key>
\t<string>Background</string>
\t<key>StandardOutPath</key>
\t<string>${escapeXml(logFile)}</string>
\t<key>StandardErrorPath</key>
\t<string>${escapeXml(logFile)}</string>
</dict>
</plist>
`;
}

function renderSystemdUnit({ description, after, cwd, env, execStart }) {
  const afterLine = ['network.target', ...(after || [])].join(' ');
  const cwdLine = cwd ? `WorkingDirectory=${cwd}\n` : '';
  const envLines = Object.entries(env)
    .map(([k, v]) => `Environment=${k}=${v}`)
    .join('\n');
  return `[Unit]
Description=${description}
After=${afterLine}

[Service]
Type=simple
${cwdLine}${envLines ? `${envLines}\n` : ''}ExecStart=${execStart}
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
`;
}

function cmdRender(services, supervisor, serviceDir, entryConfig) {
  const vars = buildVars(services);
  mkdirSync(serviceDir, { recursive: true });
  mkdirSync(path.dirname(entryConfig), { recursive: true });
  writeFileSync(entryConfig, renderCaddyfile(services), 'utf8');

  const isSystemd = supervisor === 'systemd';
  const entrySpec = {
    name: 'entry',
    description: 'ursi-flow 工作台入口（Caddy）',
    args: [vars.CADDY, 'run', '--config', vars.ENTRY_CONFIG, '--adapter', 'caddyfile'],
    cwd: '',
    env: isSystemd ? {} : { PATH: vars.SERVICE_PATH },
  };

  const specs = [
    entrySpec,
    ...services.map((svc) => {
      const svars = buildVars(services, svc);
      const cwd = svc.cwd ? path.join(svars.ROOT, svc.cwd) : svars.ROOT;
      const args = svc.cmd.map((item) => replaceVars(item, svars));
      const env = {};
      if (!isSystemd) env.PATH = svars.SERVICE_PATH;
      for (const [k, v] of Object.entries(svc.env || {})) {
        env[k] = replaceVars(v, svars);
      }
      return {
        name: svc.name,
        description: `ursi-flow ${svc.name}`,
        after: svc.after,
        args,
        cwd,
        env,
      };
    }),
  ];

  for (const spec of specs) {
    if (isSystemd) {
      const outPath = path.join(serviceDir, `ursi-${spec.name}.service`);
      writeFileSync(
        outPath,
        renderSystemdUnit({
          description: spec.description,
          after: spec.after,
          cwd: spec.cwd,
          env: spec.env,
          execStart: spec.args.join(' '),
        }),
        'utf8',
      );
    } else {
      const outPath = path.join(serviceDir, `com.ursi.${spec.name}.plist`);
      writeFileSync(
        outPath,
        renderPlist({
          label: `com.ursi.${spec.name}`,
          args: spec.args,
          cwd: spec.cwd,
          env: spec.env,
          logFile: `${vars.URSI_HOME}/logs/${spec.name}.log`,
        }),
        'utf8',
      );
    }
  }
}

function cmdShellMeta(services, mode) {
  if (mode === 'services') {
    console.log('entry');
    for (const s of services) console.log(s.name);
  } else if (mode === 'ports') {
    for (const s of services) console.log(resolvePort(s));
  } else if (mode === 'data-dirs') {
    for (const s of services) {
      const dirs = Array.isArray(s.dataDir) ? s.dataDir : s.dataDir ? [s.dataDir] : [];
      for (const d of dirs) console.log(d);
    }
  } else if (mode === 'healths') {
    for (const s of services) {
      if (s.health) console.log(s.health);
    }
  } else if (mode === 'npm-builds') {
    for (const s of services) {
      if (s.build?.workspace) console.log(`${s.name}\t${s.build.workspace}`);
    }
  } else if (mode === 'cargo-builds') {
    for (const s of services) {
      if (s.build?.cargo) console.log(s.build.cargo);
    }
  } else if (mode === 'native-builds') {
    for (const s of services) {
      if (s.build?.native) console.log(s.build.native);
    }
  } else if (mode === 'port') {
    const svc = services.find((s) => s.name === rest[1]);
    if (!svc) throw new Error(`未知服务：${rest[1]}`);
    console.log(resolvePort(svc));
  } else if (mode === 'purge-paths') {
    for (const s of services) {
      if (s.build?.target) console.log(s.build.target);
      if (s.build?.dist) console.log(s.build.dist);
    }
  } else {
    throw new Error(`未知 meta 类型：${mode}`);
  }
}

const [cmd, ...rest] = process.argv.slice(2);
const services = loadManifest();
if (cmd === 'validate') {
  cmdValidate(services);
} else if (cmd === 'render') {
  const [supervisor, serviceDir, entryConfig] = rest;
  if (!supervisor || !serviceDir || !entryConfig) {
    throw new Error('用法：render.mjs render <systemd|launchd> <serviceDir> <entryConfig>');
  }
  cmdRender(services, supervisor, serviceDir, entryConfig);
} else if (cmd === 'meta') {
  cmdShellMeta(services, rest[0]);
} else {
  throw new Error(`未知命令：${cmd}`);
}
