// Build Maquina's own offline catalog from local editorial sources. No network or external checkout is used.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { skills } from '../marketplace/skills.mjs';
import { engineering } from '../marketplace/engineering.mjs';
import { agents as existingAgents } from '../marketplace/agents.mjs';
import { extraAgents } from '../marketplace/agents-extra.mjs';
import { programmingAgents } from '../marketplace/agents-programming.mjs';
import { agentInstructions } from '../marketplace/agentInstructions.mjs';
const agents = [...existingAgents, ...extraAgents, ...programmingAgents];
import { integrations } from '../marketplace/integrations.mjs';

const project = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const output = path.join(project, 'public/marketplace');
const temp = path.join(project, '.tmp');
const stage = path.join(temp, `maquina-marketplace-build-${randomUUID()}`);
const backup = path.join(temp, `maquina-marketplace-previous-${randomUUID()}`);
const version = '1.0.0';
const notice = '# Maquina\n\nInstrucciones y recursos creados para el marketplace de Maquina. Se distribuyen como parte de la aplicación.\n';
const hash = value => createHash('sha256').update(value).digest('hex');
function within(root, target) {
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`Ruta fuera del destino autorizado: ${target}`);
}
function generatedFiles(root) {
  if (!fs.existsSync(root)) return [];
  const result = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Enlace inesperado en los recursos generados: ${file}`);
      if (entry.isDirectory()) walk(file); else result.push(path.relative(root, file));
    }
  };
  walk(root); return result;
}
function copyGenerated(from, to, files) {
  for (const name of files.toSorted((a, b) => Number(a === 'catalog.json') - Number(b === 'catalog.json'))) {
    const target = path.join(to, name); within(to, target);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const bytes = fs.readFileSync(path.join(from, name));
    if (!fs.existsSync(target) || !fs.readFileSync(target).equals(bytes)) fs.writeFileSync(target, bytes);
  }
}
function markdown(item, name = item.slug) {
  return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(item.description)}\n---\n\n# ${item.name}\n\n${item.description}\n\n## Procedimiento\n\n${item.steps.map((step, i) => `${i + 1}. ${step}`).join('\n')}\n\n## Resultado\n\n${item.deliverable}\n\nAl preparar la entrega puedes consultar [la guía del resultado](references/entregable.md). Usa el material y las herramientas disponibles en Maquina. Si falta un dato que impide continuar, identifica ese dato y explica para qué lo necesitas.\n`;
}
function filesFor(item, name = item.slug) {
  return [
    { path: `${name}/SKILL.md`, content: markdown(item, name) },
    { path: `${name}/references/entregable.md`, content: `# Entrega: ${item.name}\n\n${item.deliverable}\n\n## Revisión del resultado\n\n${item.steps.map(step => `- [ ] ${step}`).join('\n')}\n\n## Registro\n\n- Material examinado y alcance de la tarea.\n- Resultado obtenido y evidencia que lo respalda.\n- Decisiones o información pendientes, si las hay.\n` },
    { path: `${name}/NOTICE.md`, content: notice },
  ];
}
function publishSkill(item, files, skillCount = 1) {
  const bytes = JSON.stringify({ id: `skill:${item.slug}`, files });
  fs.writeFileSync(path.join(stage, 'bundles', `${item.slug}.json`), bytes);
  return { id: `skill:${item.slug}`, kind: 'skill', slug: item.slug, name: item.name, description: item.description, category: item.category,
    featured: ['change-review', 'evidence-brief', 'project-plan', 'engineering-toolkit'].includes(item.slug), publisher: 'Maquina', version,
    license: 'Incluida con Maquina', sha256: hash(bytes), skillCount, preview: files.find(f => f.path === `${item.slug}/SKILL.md`).content };
}
within(project, output); within(temp, stage); within(temp, backup);
fs.mkdirSync(path.join(stage, 'bundles'), { recursive: true });
try {
  const entries = skills.map(item => publishSkill(item, filesFor(item)));
  const toolkit = { slug: 'engineering-toolkit', name: 'Taller de ingeniería', category: 'coding', description: 'Un conjunto de 52 habilidades para analizar, construir, comprobar y mantener proyectos de software.', steps: ['Busca la habilidad que corresponda al problema actual.', 'Lee sus instrucciones y utiliza las comprobaciones relevantes para el proyecto.', 'Reúne el resultado sin cargar habilidades que no contribuyan al encargo.'], deliverable: 'Una intervención técnica acotada, con resultados comprobados y contexto suficiente para continuar.' };
  const toolkitFiles = filesFor(toolkit);
  const index = toolkitFiles.find(f => f.path === `${toolkit.slug}/SKILL.md`);
  index.content += `\n## Habilidades del taller\n\n${engineering.map(item => `- [${item.name}](../engineering-${item.slug}/SKILL.md): ${item.description}`).join('\n')}\n`;
  for (const item of engineering) toolkitFiles.push(...filesFor(item, `engineering-${item.slug}`));
  entries.push(publishSkill(toolkit, toolkitFiles, engineering.length + 1));
  const knownSkills = new Map(entries.map(e => [e.slug, e]));
  for (const item of agents) {
    for (const dependency of item.skills) if (!knownSkills.has(dependency)) throw new Error(`${item.slug}: habilidad inexistente ${dependency}`);
    const instructions = agentInstructions(item, knownSkills);
    entries.push({ id: `agent:${item.slug}`, kind: 'agent', slug: item.slug, name: item.name, title: item.title, description: item.description, category: item.category, publisher: 'Maquina', version: '1.1.0', license: 'Incluido con Maquina', instructions, skills: item.skills, routines: item.routines, avatar: item.avatar, avatarReason: item.avatarReason, featured: ['code-review-partner', 'project-partner', 'research-analyst', 'launch-coordinator'].includes(item.slug) });
  }
  // Icons downloaded by scripts/syncIntegrationIcons.mjs ship with the app; the provider address is the fallback.
  const iconDir = path.join(project, 'public/integrations/apps');
  const icons = new Map((fs.existsSync(iconDir) ? fs.readdirSync(iconDir) : []).map(name => [name.replace(/\.[a-z]+$/, ''), `/integrations/apps/${name}`]));
  for (const item of integrations) entries.push({ ...item, iconUrl: icons.get(item.slug) || item.iconUrl, id: `plugin:${item.slug}`, kind: 'plugin', featured: ['notion', 'figma', 'linear', 'sentry', 'supabase', 'canva', 'zapier', 'miro'].includes(item.slug) });
  if (new Set(entries.map(e => e.id)).size !== entries.length) throw new Error('El catálogo contiene identificadores duplicados');
  const catalog = { schemaVersion: 1, id: 'maquina-marketplace', publisher: 'Maquina', language: 'es', version: '1.1.0', entries };
  fs.writeFileSync(path.join(stage, 'catalog.json'), JSON.stringify(catalog, null, 2) + '\n');
  fs.writeFileSync(path.join(stage, 'README.md'), '# Marketplace de Maquina\n\nCatálogo propio mantenido en español en marketplace/. Se genera con node scripts/buildMarketplaceCatalog.mjs. Los perfiles, instrucciones, ejemplos y recursos de habilidades están redactados para Maquina. Las integraciones utilizan los contratos públicos de sus respectivos proveedores y sus herramientas externas conservan sus propias condiciones.\n');
  // Replace only generated assets. Copy individual files because desktop dev servers watch these directories on Windows.
  const nextFiles = generatedFiles(stage);
  const previousFiles = generatedFiles(output);
  if (fs.existsSync(output)) {
    if (fs.lstatSync(output).isSymbolicLink() || fs.realpathSync(output).toLowerCase() !== output.toLowerCase()) throw new Error('La carpeta del catálogo no coincide con el destino esperado');
    copyGenerated(output, backup, previousFiles);
  }
  try {
    copyGenerated(stage, output, nextFiles);
    for (const name of previousFiles.filter(name => !nextFiles.includes(name))) { const obsolete = path.join(output, name); within(output, obsolete); fs.rmSync(obsolete); }
  } catch (error) {
    copyGenerated(backup, output, previousFiles);
    for (const name of nextFiles.filter(name => !previousFiles.includes(name))) { const extra = path.join(output, name); within(output, extra); fs.rmSync(extra, { force: true }); }
    throw error;
  }
  if (fs.existsSync(backup)) { within(temp, fs.realpathSync(backup)); fs.rmSync(backup, { recursive: true }); }
  within(temp, fs.realpathSync(stage)); fs.rmSync(stage, { recursive: true });
  console.log(`Catálogo de Maquina: ${agents.length} bots, ${skills.length + 1} entradas de habilidades y ${integrations.length} integraciones. Taller: ${engineering.length} habilidades.`);
} catch (error) {
  if (fs.existsSync(stage)) { within(temp, fs.realpathSync(stage)); fs.rmSync(stage, { recursive: true }); }
  throw error;
}
