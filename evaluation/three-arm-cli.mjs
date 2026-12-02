import { readFile } from 'node:fs/promises';
import { evaluateThreeArms, threeArmPlanTemplate } from './three-arm.mjs';
import { incidentReportDigest } from './incident-eval.mjs';

const [command, ...paths] = process.argv.slice(2);
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
try {
  let result;
  if (command === 'template' && paths.length === 0) result = await threeArmPlanTemplate();
  else if (command === 'score' && paths.length === 2) {
    const [plan, runs] = await Promise.all(paths.map(readJson));
    result = await evaluateThreeArms(plan, runs);
  } else if (command === 'digest' && paths.length === 1) {
    result = { reportSha256: incidentReportDigest(await readJson(paths[0])) };
  } else throw new Error('Usage: node evaluation/three-arm-cli.mjs template | score <plan.json> <runs.json> | digest <artifact.json>');
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
