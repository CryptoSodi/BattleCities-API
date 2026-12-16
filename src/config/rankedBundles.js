// Reviewed local campaign bundle. Replace pins only after a new build is reviewed.
// No discovery from BC_TEST_* or from the database. The registry is identical
// across two archived releases, so a registry hash alone is not an approval.
const { createHash } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const path = require('node:path');

const campaign = Object.freeze({
  build: '1.0.52',
  manifest: '07209b9ffdca3b1b7aeb3a2b3d9248383374d94eb059ec343c93588d3b743f2c',
  files: Object.freeze({
    'ReplayVerifier.dll': 'f7a4aaf936f0a84f89e3a9720f95e4d4864ebd3bbda4237ecf85373b0b299135',
    'ReplayVerifier.deps.json': '513ccefed08dff849b335ac28fd7d554424341c7c4652ca66232c839ccbdc36d',
    'ReplayVerifier.runtimeconfig.json': '3c0bf772b95c93363a0a14e5df78e4ec408c90f04cb7103205af97b2d276fab0',
    'Newtonsoft.Json.dll': '7292d3eb508652d14726749dd27094f2d481aeccf2db6427b62f68a71460897e',
  }),
});

function requireApproval(build, manifest, verifier) {
  if (build !== campaign.build || manifest !== campaign.manifest ||
      verifier !== campaign.files['ReplayVerifier.dll']) {
    throw new Error('Unapproved ranked build, manifest or verifier pin mismatch');
  }
}

async function verifyFiles(dll, build, digest) {
  if (!dll || !path.isAbsolute(dll) || path.basename(dll) !== 'ReplayVerifier.dll' ||
      digest !== process.env.BATTLECITY_RANKED_VERIFIER_SHA256) {
    throw new Error('Ranked verifier pin mismatch');
  }
  requireApproval(build, campaign.manifest, digest);
  for (const [name, expected] of Object.entries(campaign.files)) {
    const bytes = await readFile(path.join(path.dirname(dll), name));
    if (createHash('sha256').update(bytes).digest('hex') !== expected)
      throw new Error('Ranked verifier pin mismatch for ' + name);
  }
}

module.exports = { requireApproval, verifyFiles };
