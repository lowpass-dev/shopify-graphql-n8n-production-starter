import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const workflowsDir = path.resolve('workflows');
const files = fs.readdirSync(workflowsDir).filter((f) => f.endsWith('.json')).sort();

assert.ok(files.length >= 4, `Expected at least 4 workflow JSONs, found ${files.length}`);

const FORBIDDEN_SECRET_PATTERNS = [
  /shpat_[A-Za-z0-9]{12,}/,
  /hooks\.slack\.com\/services\/T[A-Z0-9]{8,}\/B[A-Z0-9]{8,}\/[A-Za-z0-9]{16,}/,
];

for (const file of files) {
  const fullPath = path.join(workflowsDir, file);
  const raw = fs.readFileSync(fullPath, 'utf8');

  // 1. Secret leak scan
  for (const pattern of FORBIDDEN_SECRET_PATTERNS) {
    assert.ok(!pattern.test(raw), `Potential hardcoded secret matched in ${file}`);
  }

  // 2. Valid n8n JSON structure
  const wf = JSON.parse(raw);
  assert.ok(typeof wf.name === 'string' && wf.name.length > 0, `${file}: missing workflow name`);
  assert.ok(Array.isArray(wf.nodes) && wf.nodes.length > 0, `${file}: missing nodes array`);
  assert.ok(typeof wf.connections === 'object' && wf.connections !== null, `${file}: missing connections`);
  assert.equal(wf.active, false, `${file}: blueprint workflows must ship inactive (active: false)`);

  // 3. Unique node IDs & names, and zero deprecated native Shopify REST nodes
  const nodeIds = new Set();
  const nodeNames = new Set();
  for (const node of wf.nodes) {
    assert.ok(!nodeIds.has(node.id), `${file}: duplicate node id ${node.id}`);
    assert.ok(!nodeNames.has(node.name), `${file}: duplicate node name ${node.name}`);
    assert.notEqual(
      node.type,
      'n8n-nodes-base.shopify',
      `${file}: deprecated native Shopify REST node must not be used; use Raw GraphQL HTTP Request`
    );
    nodeIds.add(node.id);
    nodeNames.add(node.name);
  }

  // 4. Connection graph integrity (every source & target exists)
  for (const [sourceName, outputs] of Object.entries(wf.connections)) {
    assert.ok(nodeNames.has(sourceName), `${file}: connection source "${sourceName}" does not exist`);
    for (const branchList of Object.values(outputs)) {
      for (const targets of branchList) {
        for (const target of targets) {
          assert.ok(
            nodeNames.has(target.node),
            `${file}: connection target "${target.node}" from "${sourceName}" does not exist`
          );
        }
      }
    }
  }

  // 5. All operational workflows attach the Global Error Handler
  if (!file.startsWith('03_')) {
    assert.ok(
      wf.settings?.errorWorkflow,
      `${file}: operational workflow must declare settings.errorWorkflow`
    );
  }

  console.log(`OK  ${file} (${wf.nodes.length} nodes)`);
}

console.log(`\nValidated ${files.length} n8n workflow blueprints cleanly.`);
