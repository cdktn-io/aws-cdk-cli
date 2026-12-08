/**
 * A CLI plugin that registers a deployment engine for engine id 'file'.
 *
 * Each stack entry holds a `stack.json` ({ resources: { name: { type, properties } }, outputs: { name: value } }).
 * The engine keeps the deployed copy as `state.json` in its workspace. Properties named
 * `secret` are redacted from rendered changes. It uses no toolkit-lib import.
 *
 * Engine configuration (cdk.json "engines": { "file": { ... } }):
 * - failOn: name of a resource whose creation fails after the resources before it were written.
 */
const fs = require('fs');
const path = require('path');

function readJson(file, fallback) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')) : fallback;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, undefined, 2));
}

function statePath(context) {
  return path.join(context.workspaceDirectory, 'state.json');
}

function emptyState() {
  return { resources: {}, outputs: {} };
}

function redact(properties) {
  return JSON.stringify(Object.fromEntries(Object.entries(properties ?? {}).map(([k, v]) => [k, k === 'secret' ? '(sensitive)' : v])));
}

const engine = {
  engineIds: ['file'],

  capabilities() {
    return { rollback: false, parameters: false, tags: false };
  },

  async prepare(stack, _options, context) {
    const desired = readJson(path.join(stack.entryPath, 'stack.json'), emptyState());
    const current = readJson(statePath(context), emptyState());
    const lines = [];
    const destructiveChanges = [];
    let touchesIam = false;

    for (const [name, res] of Object.entries(desired.resources)) {
      const old = current.resources[name];
      if (!old) {
        lines.push(`+ ${name} (${res.type}) ${redact(res.properties)}`);
      } else if (old.type !== res.type) {
        lines.push(`-/+ ${name} (${old.type} -> ${res.type})`);
        destructiveChanges.push({ address: name, action: 'replace', resourceType: old.type });
      } else if (JSON.stringify(old.properties) !== JSON.stringify(res.properties)) {
        lines.push(`~ ${name} (${res.type}) ${redact(res.properties)}`);
      } else {
        continue;
      }
      touchesIam = touchesIam || res.type.startsWith('iam.');
    }
    for (const [name, old] of Object.entries(current.resources)) {
      if (!desired.resources[name]) {
        lines.push(`- ${name} (${old.type})`);
        destructiveChanges.push({ address: name, action: 'delete', resourceType: old.type });
        touchesIam = touchesIam || old.type.startsWith('iam.');
      }
    }
    const outputsChanged = JSON.stringify(current.outputs) !== JSON.stringify(desired.outputs ?? {});

    return {
      noOp: lines.length === 0 && !outputsChanged,
      destructiveChanges,
      permissionChange: touchesIam ? 'broadening' : 'none',
      render: () => [`Changes to ${stack.displayName}:`, ...lines].join('\n'),
      desired,
    };
  },

  async execute(stack, prepared, context) {
    const state = readJson(statePath(context), emptyState());
    for (const [name, res] of Object.entries(prepared.desired.resources)) {
      if (context.engineConfig.failOn === name) {
        writeJson(statePath(context), state);
        return { type: 'partial-apply', message: `creating ${name} failed; state.json in ${context.workspaceDirectory} holds what was written` };
      }
      state.resources[name] = res;
      await context.progress({ message: `${name}: written`, status: 'progress', resource: name });
    }
    for (const name of Object.keys(state.resources)) {
      if (!prepared.desired.resources[name]) {
        delete state.resources[name];
      }
    }
    state.outputs = prepared.desired.outputs ?? {};
    writeJson(statePath(context), state);
    return { type: 'success', outputs: state.outputs };
  },

  async destroy(_stack, context) {
    const file = statePath(context);
    if (!fs.existsSync(file)) {
      return { type: 'success', existed: false };
    }
    fs.unlinkSync(file);
    return { type: 'success', existed: true };
  },

  async outputs(_stack, context) {
    return readJson(statePath(context), emptyState()).outputs;
  },
};

module.exports = {
  version: '1',
  init(host) {
    host.registerDeploymentEngineAlpha(engine);
  },
};
