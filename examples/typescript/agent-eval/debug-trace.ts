import 'dotenv/config';

import { Dataset, evaluate, observe, Scorer, TraceRoot } from '@traceroot-ai/traceroot';

const inventory = {
  NOTEBOOK: 7,
  PENCIL: 70,
} as const;

type Sku = keyof typeof inventory;
type CaseInput = { requestedSku: Sku; lookupSku: Sku };

function lookupInventory(sku: Sku) {
  return { sku, quantity: inventory[sku] };
}

async function runAgent({ requestedSku, lookupSku }: CaseInput, trace: boolean) {
  const toolResult = trace
    ? await observe({ name: 'lookup_inventory', type: 'tool' }, lookupInventory, lookupSku)
    : lookupInventory(lookupSku);
  return {
    answer: `${requestedSku} has ${toolResult.quantity} units in stock.`,
    toolResult,
  };
}

const scoreName = 'matches_expected_answer';
const matchesExpectedAnswer = Scorer.code(
  { name: scoreName, valueType: 'boolean' },
  (ctx) => {
    const { answer } = ctx.output as Awaited<ReturnType<typeof runAgent>>;
    return { name: scoreName, value: answer === ctx.expected };
  },
);

async function main() {
  const upload = process.argv.includes('--upload');
  const apiKey = process.env.TRACEROOT_API_KEY?.trim();
  if (upload && (!apiKey || apiKey === 'your_traceroot_api_key_here')) {
    throw new Error('--upload requires a TraceRoot project API key in TRACEROOT_API_KEY');
  }

  // Only the tool argument changes between cases. The requested SKU and expected answer stay fixed.
  const dataset = new Dataset('Inventory tool-call demo', null, { key: 'inventory-tool-call-demo' });
  const expected = 'NOTEBOOK has 7 units in stock.';
  dataset.add({ requestedSku: 'NOTEBOOK', lookupSku: 'NOTEBOOK' }, { id: 'correct-sku', expected });
  dataset.add({ requestedSku: 'NOTEBOOK', lookupSku: 'PENCIL' }, { id: 'wrong-sku', expected });

  if (upload) TraceRoot.initialize({ apiKey, instrumentModules: {} });
  try {
    const result = await evaluate({
      name: 'Inventory tool-call demo',
      evaluationKey: 'inventory-tool-call-demo',
      dataset,
      task: (input) => runAgent(input as CaseInput, upload),
      scorers: [matchesExpectedAnswer],
      local: !upload,
    });

    let passedCount = 0;
    for (const item of result.itemResults) {
      if (item.error) throw new Error(`${item.caseId}: ${item.error}`);
      const score = item.scores.find(({ name }) => name === scoreName);
      if (typeof score?.value !== 'boolean') {
        throw new Error(`${item.caseId} did not produce ${scoreName}`);
      }
      if (score.value) passedCount += 1;
      const { answer, toolResult } = item.output as Awaited<ReturnType<typeof runAgent>>;
      console.log(`${score.value ? 'PASS' : 'FAIL'} ${item.caseId}: ${answer}`);
      console.log(`  lookup_inventory(${toolResult.sku}) returned ${toolResult.quantity}`);
    }
    console.log(`\n${passedCount}/${result.caseCount} answers matched the expected answer.`);

    if (upload) {
      await TraceRoot.flush();
      const { dashboardUrl, failedResultCount } = result.uploadState;
      if (!dashboardUrl || failedResultCount) {
        throw new Error('The evaluation run or one of its results did not upload.');
      }
      console.log(`\nView the run: ${dashboardUrl}`);
    }
  } finally {
    if (upload) await TraceRoot.shutdown();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
