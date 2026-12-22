// DS Checker : vérifie que les frames sélectionnés utilisent les variables publiées du DS.
// Aucun build : fichier JS chargé directement par Figma (Plugins > Development > Import from manifest).

const DEFAULT_LIBRARY = 'Parsec Design System';
const STORAGE_KEY = 'registry';
const EPS_COLOR = 0.005;
const EPS_NUM = 0.01;

// Préfixes de noms de variables par propriété (noms normalisés : "/" -> "-", minuscules).
const NUMBER_PREFIXES = {
  padding: ['padding'],
  gap: ['gap', 'spacing'],
  strokeWeight: ['border', 'stroke'],
  opacity: ['opacity'],
};
const ICON_TYPES = ['VECTOR', 'STAR', 'POLYGON', 'LINE', 'BOOLEAN_OPERATION'];

figma.showUI(__html__, { width: 480, height: 680, themeColors: true });

let registry = null; // { library, builtAt, tokens: [{ key, name, type, value, collection }] }
let issues = []; // dernière analyse

const norm = (s) => s.toLowerCase().replace(/[\s/]+/g, '-');

// ---------- Référentiel ----------

async function resolveLight(variable) {
  let v = variable;
  for (let depth = 0; depth < 10; depth++) {
    const col = await figma.variables.getVariableCollectionByIdAsync(v.variableCollectionId);
    const mode = col.modes.find((m) => /light/i.test(m.name)) || col.modes[0];
    const val = v.valuesByMode[mode.modeId];
    if (val && typeof val === 'object' && val.type === 'VARIABLE_ALIAS') {
      v = await figma.variables.getVariableByIdAsync(val.id);
      if (!v) return null;
    } else {
      return val;
    }
  }
  return null;
}

async function buildRegistry(libraryName) {
  const cols = await figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync();
  const wanted = cols.filter((c) => c.libraryName.toLowerCase().includes(libraryName.toLowerCase()));
  if (wanted.length === 0) {
    const libs = [...new Set(cols.map((c) => c.libraryName))];
    throw new Error(
      `Aucune bibliothèque "${libraryName}" activée dans ce fichier. Bibliothèques disponibles : ${libs.join(', ') || 'aucune'}.`,
    );
  }
  const tokens = [];
  for (const col of wanted) {
    const vars = await figma.teamLibrary.getVariablesInLibraryCollectionAsync(col.key);
    for (const lv of vars) {
      if (lv.resolvedType !== 'COLOR' && lv.resolvedType !== 'FLOAT') continue;
      const imported = await figma.variables.importVariableByKeyAsync(lv.key);
      const value = await resolveLight(imported);
      if (value === null || value === undefined) continue;
      tokens.push({ key: lv.key, name: lv.name, type: lv.resolvedType, value, collection: col.name });
    }
  }
  registry = { library: libraryName, builtAt: Date.now(), tokens };
  await figma.clientStorage.setAsync(STORAGE_KEY, registry);
}

// ---------- Matching ----------

function tokensByPrefix(type, prefixes) {
  return registry.tokens.filter((t) => {
    if (t.type !== type) return false;
    const n = norm(t.name);
    return prefixes.some((p) => n.startsWith(p + '-') || n.includes('-' + p + '-') || n.startsWith(p + '-'));
  });
}

// Retourne { token, approx } ou { ambiguous: [...] } ou { none: true }
function pick(scored) {
  if (scored.length === 0) return { none: true };
  scored.sort((a, b) => a.d - b.d);
  const best = scored[0];
  const ties = scored.filter((s) => s.d - best.d < 1e-6);
  if (ties.length > 1) return { ambiguous: ties.map((t) => t.token.name) };
  return { token: best.token, approx: best.exact === false };
}

function matchColor(tokens, c, alpha) {
  const scored = tokens.map((token) => {
    const v = token.value;
    const d = Math.sqrt((v.r - c.r) ** 2 + (v.g - c.g) ** 2 + (v.b - c.b) ** 2 + ((v.a ?? 1) - alpha) ** 2);
    return { token, d, exact: d <= EPS_COLOR };
  });
  // Tous les tokens à égalité exacte sont ambigus : on regroupe sur d<=EPS
  const exact = scored.filter((s) => s.exact);
  if (exact.length > 0) {
    if (exact.length > 1) return { ambiguous: exact.map((s) => s.token.name) };
    return { token: exact[0].token, approx: false };
  }
  return pick(scored);
}

function matchNumber(tokens, n) {
  const scored = tokens.map((token) => {
    const d = Math.abs(token.value - n);
    return { token, d, exact: d <= EPS_NUM };
  });
  const exact = scored.filter((s) => s.exact);
  if (exact.length > 0) {
    if (exact.length > 1) return { ambiguous: exact.map((s) => s.token.name) };
    return { token: exact[0].token, approx: false };
  }
  return pick(scored);
}

// ---------- Analyse ----------

const hex = (c) =>
  '#' + [c.r, c.g, c.b].map((x) => Math.round(x * 255).toString(16).padStart(2, '0')).join('').toUpperCase();

function isIcon(node) {
  if (ICON_TYPES.includes(node.type)) return true;
  let p = node.parent;
  for (let i = 0; i < 3 && p && p.type !== 'PAGE' && p.type !== 'SECTION'; i++, p = p.parent) {
    if (/icon/i.test(p.name)) return true;
  }
  return false;
}

async function containerName(target) {
  let p = target;
  while (p && p.type !== 'COMPONENT' && p.type !== 'PAGE') p = p.parent;
  if (p && p.type === 'COMPONENT') return p.parent && p.parent.type === 'COMPONENT_SET' ? p.parent.name : p.name;
  return null;
}

async function analyzeFrame(frame, seen) {
  const out = [];

  async function add(node, prop, message, resolution, fix, extra = {}) {
    // Un nœud dans une instance locale : la correction se fait dans le composant parent.
    let targetId = node.id;
    let viaParent = null;
    if (node.id.startsWith('I')) {
      targetId = node.id.split(';').pop();
      const target = await figma.getNodeByIdAsync(targetId);
      if (!target) targetId = null;
      else viaParent = await containerName(target);
    }
    const dedupe = `${targetId || node.id}|${prop}`;
    if (targetId && seen.has(dedupe)) return;
    if (targetId) seen.add(dedupe);

    let status = 'none';
    let tokenName = null;
    let hint = '';
    if (fix && resolution) {
      if (resolution.token) {
        status = resolution.approx ? 'approx' : 'exact';
        tokenName = resolution.token.name;
      } else if (resolution.ambiguous) {
        status = 'ambiguous';
        hint = `Ambigu : ${resolution.ambiguous.slice(0, 4).join(', ')}${resolution.ambiguous.length > 4 ? '…' : ''}`;
      } else {
        hint = 'Aucun token correspondant dans le DS';
      }
    }
    const id = `${issues.length + out.length}`;
    out.push({
      id,
      nodeId: node.id,
      nodeName: node.name,
      targetId,
      viaParent,
      prop,
      message,
      status, // exact | approx | ambiguous | none
      tokenName,
      hint,
      canFix: !!targetId && fix && (status === 'exact' || status === 'approx'),
      fix: fix && resolution && resolution.token ? { ...fix, key: resolution.token.key, resetOpacity: !!extra.resetOpacity } : null,
    });
  }

  const colorTokens = {};
  const tokensFor = (role) => (colorTokens[role] ??= registry.tokens.filter((t) => t.type === 'COLOR' && norm(t.name).startsWith(role + '-')));
  const numTokens = {};
  const numFor = (kind) => (numTokens[kind] ??= tokensByPrefix('FLOAT', NUMBER_PREFIXES[kind]));

  async function checkPaints(node, field, role) {
    const paints = node[field];
    if (!Array.isArray(paints)) return;
    for (let i = 0; i < paints.length; i++) {
      const p = paints[i];
      if (p.visible === false || p.type !== 'SOLID') continue; // images et dégradés ignorés
      if (p.boundVariables && p.boundVariables.color) continue;
      const alpha = p.opacity ?? 1;
      const res = matchColor(tokensFor(role), p.color, alpha);
      const label = field === 'fills' ? 'Fill' : 'Stroke';
      await add(node, `${field}[${i}]`, `${label} ${hex(p.color)}${alpha < 1 ? ` (${Math.round(alpha * 100)} %)` : ''} non relié à une variable`, res, { kind: 'paint', field, index: i }, {
        resetOpacity: res.token && (res.token.value.a ?? 1) < 1,
      });
    }
  }

  async function checkNumber(node, field, kind, label, extraFix = {}) {
    const v = node[field];
    if (typeof v !== 'number' || v <= 0) return;
    if (node.boundVariables && node.boundVariables[field]) return;
    const res = matchNumber(numFor(kind), v);
    await add(node, field, `${label} ${v} px non relié à une variable`, res, { kind: 'field', fields: [field], ...extraFix });
  }

  async function visit(node, depth) {
    if (node.visible === false) return;

    const isText = node.type === 'TEXT';
    const mainComp = node.type === 'INSTANCE' ? await node.getMainComponentAsync() : null;

    // Composant enfant non relié
    if (node.type === 'INSTANCE' && depth > 0 && mainComp && !mainComp.remote) {
      await add(node, 'component', `Instance du composant local « ${mainComp.name} » (hors DS)`, null, null);
    }

    // Fill / Stroke
    if (isText) {
      if (node.fills !== figma.mixed) await checkPaints(node, 'fills', 'text');
    } else if ('fills' in node) {
      await checkPaints(node, 'fills', isIcon(node) ? 'icon' : 'surface');
    }
    if ('strokes' in node && node.strokes.length > 0) {
      await checkPaints(node, 'strokes', isIcon(node) ? 'icon' : 'border');
      const sides = ['strokeTopWeight', 'strokeRightWeight', 'strokeBottomWeight', 'strokeLeftWeight'].filter((f) => f in node && node[f] > 0);
      if (sides.length > 0) {
        const unbound = sides.filter((f) => !(node.boundVariables && node.boundVariables[f]));
        if (unbound.length > 0) {
          const w = node[unbound[0]];
          const res = matchNumber(numFor('strokeWeight'), w);
          await add(node, 'strokeWeight', `Épaisseur de stroke ${w} px non reliée à une variable`, res, { kind: 'field', fields: unbound });
        }
      }
    }

    // Auto layout
    if ('layoutMode' in node && node.layoutMode !== 'NONE') {
      for (const f of ['paddingLeft', 'paddingRight', 'paddingTop', 'paddingBottom']) {
        await checkNumber(node, f, 'padding', `Padding (${f.replace('padding', '').toLowerCase()})`);
      }
      if (node.primaryAxisAlignItems !== 'SPACE_BETWEEN') await checkNumber(node, 'itemSpacing', 'gap', 'Gap');
      if (node.layoutWrap === 'WRAP') await checkNumber(node, 'counterAxisSpacing', 'gap', 'Gap (lignes)');
    }

    // Effects
    if ('effects' in node && node.effects.length > 0 && !node.effectStyleId) {
      const bound = node.effects.some((e) => e.boundVariables && Object.keys(e.boundVariables).length > 0);
      if (!bound) await add(node, 'effects', 'Effet (ombre / flou) sans style ni variable', null, null);
    }

    // Typographie
    if (isText && node.textStyleId !== figma.mixed) {
      const bv = node.boundVariables || {};
      if (!node.textStyleId && !bv.fontSize && !bv.fontFamily) {
        await add(node, 'typography', `Typographie ${node.fontSize} px sans style ni variable`, null, null);
      }
    }

    // Opacité
    if ('opacity' in node && node.opacity < 1 && !(node.boundVariables && node.boundVariables.opacity)) {
      const res = matchNumber(numFor('opacity'), node.opacity);
      await add(node, 'opacity', `Opacité ${Math.round(node.opacity * 100)} % non reliée à une variable`, res, { kind: 'field', fields: ['opacity'] });
    }

    // Contenu des instances DS ignoré
    if (mainComp && mainComp.remote) return;
    if ('children' in node && node.type !== 'INSTANCE' || (node.type === 'INSTANCE' && mainComp && !mainComp.remote)) {
      for (const child of node.children) await visit(child, depth + 1);
    }
  }

  await visit(frame, 0);
  return out;
}

function collectFrames(selection) {
  const frames = [];
  const FRAME_TYPES = ['FRAME', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE'];
  for (const n of selection) {
    if (n.type === 'SECTION') {
      for (const c of n.children) if (FRAME_TYPES.includes(c.type)) frames.push(c);
    } else if (FRAME_TYPES.includes(n.type)) {
      frames.push(n);
    }
  }
  return frames;
}

async function analyze() {
  if (!registry) throw new Error('Référentiel vide : cliquez d’abord sur « Actualiser le référentiel ».');
  const frames = collectFrames(safeSelection());
  if (frames.length === 0) throw new Error('Sélectionnez une ou plusieurs sections (ou frames).');
  issues = [];
  const seen = new Set();
  const result = [];
  for (const f of frames) {
    const found = await analyzeFrame(f, seen);
    issues.push(...found);
    result.push({ frameId: f.id, frameName: f.name, issues: found.map(publicIssue) });
  }
  return result;
}

const publicIssue = ({ fix, ...rest }) => rest;

// ---------- Corrections ----------

async function applyFix(issue) {
  const target = await figma.getNodeByIdAsync(issue.targetId);
  if (!target) throw new Error('Nœud introuvable');
  const variable = await figma.variables.importVariableByKeyAsync(issue.fix.key);
  const f = issue.fix;
  if (f.kind === 'paint') {
    const paints = JSON.parse(JSON.stringify(target[f.field]));
    let p = figma.variables.setBoundVariableForPaint(target[f.field][f.index], 'color', variable);
    if (f.resetOpacity) p = { ...p, opacity: 1 };
    paints[f.index] = p;
    target[f.field] = paints;
  } else {
    for (const field of f.fields) target.setBoundVariable(field, variable);
  }
}

async function fixIssues(ids) {
  const done = [];
  const failed = [];
  for (const id of ids) {
    const issue = issues.find((i) => i.id === id);
    if (!issue || !issue.canFix) continue;
    try {
      await applyFix(issue);
      done.push(id);
    } catch (e) {
      failed.push({ id, error: String(e.message || e) });
    }
  }
  return { done, failed };
}

// ---------- Messages ----------

// Le getter selection lève une erreur si un nœud sélectionné vient d'être supprimé.
function safeSelection() {
  try {
    return [...figma.currentPage.selection];
  } catch (e) {
    return [];
  }
}
const selectionCount = () => safeSelection().length;

function registryMeta() {
  return registry
    ? { library: registry.library, builtAt: registry.builtAt, count: registry.tokens.length, colors: registry.tokens.filter((t) => t.type === 'COLOR').length }
    : null;
}

figma.ui.onmessage = async (msg) => {
  try {
    if (msg.type === 'init') {
      registry = (await figma.clientStorage.getAsync(STORAGE_KEY)) || null;
      figma.ui.postMessage({ type: 'state', registry: registryMeta(), defaultLibrary: registry ? registry.library : DEFAULT_LIBRARY, selection: selectionCount() });
    } else if (msg.type === 'refresh') {
      await buildRegistry(msg.library || DEFAULT_LIBRARY);
      figma.ui.postMessage({ type: 'state', registry: registryMeta(), defaultLibrary: registry.library, selection: selectionCount() });
    } else if (msg.type === 'analyze') {
      const frames = await analyze();
      figma.ui.postMessage({ type: 'results', frames });
    } else if (msg.type === 'fix') {
      const res = await fixIssues(msg.ids);
      figma.ui.postMessage({ type: 'fixed', ...res });
      if (res.done.length) figma.notify(`${res.done.length} correction(s) appliquée(s) (Ctrl+Z pour annuler)`);
    } else if (msg.type === 'select') {
      const n = await figma.getNodeByIdAsync(msg.id);
      if (n && n.type !== 'PAGE' && n.type !== 'DOCUMENT') {
        figma.currentPage.selection = [n];
        figma.viewport.scrollAndZoomIntoView([n]);
      }
    }
  } catch (e) {
    figma.ui.postMessage({ type: 'error', message: String(e.message || e) });
  }
};

figma.on('selectionchange', () => {
  figma.ui.postMessage({ type: 'selection', selection: selectionCount() });
});
