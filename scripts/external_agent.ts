import { existsSync, readFileSync } from "fs";

const GUARD_URL = (process.env.GUARD_URL || "https://liquidity-shield-demo.vercel.app").trim();

function loadEnvFromApp() {
  const candidates = [
    `${process.cwd()}/app/.env.local`,
    `${process.cwd()}/.env.local`,
  ];
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    for (const line of readFileSync(p, "utf8").split("\n")) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const i = t.indexOf("=");
      if (i < 0) continue;
      const k = t.slice(0, i).trim();
      const v = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
      if (!process.env[k]) process.env[k] = v;
    }
    break;
  }
}

async function fetchState(policy?: string) {
  const q = policy ? `?policy=${encodeURIComponent(policy)}` : "";
  const r = await fetch(`${GUARD_URL}/api/state${q}`, { cache: "no-store" });
  const data = await r.json();
  if (!r.ok) throw new Error(`State error: ${JSON.stringify(data)}`);
  return data;
}

function parseSecretEnv(name: string): number[] | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) return parsed.map(Number);
  } catch {
    // ignore malformed secret env
  }
  return undefined;
}

async function main() {
  loadEnvFromApp();

  const policy = (process.env.POLICY || "").trim();
  const noLlm = process.env.NO_LLM === "1";
  const enforceDesired = process.env.ENFORCE_DESIRED === "1";

  console.log("=== External AI Agent starting ===");
  console.log("Guard:", GUARD_URL);
  console.log("Target policy:", policy || "(Hosted Demo Policy)");
  if (noLlm) console.log("Mode: NO_LLM=1 (deterministic proposal)");

  const state = await fetchState(policy || undefined);

  const sourceBalance = Number(state.vault.sourceBalance);
  const maxRisk = Number(state.policy.maxRiskScore);
  const maxTransfer = Number(state.riskConfig.maxTransferAmount);
  const maxWindow = Number(state.riskConfig.maxWindowAmount);
  const spent = Number(state.spendWindow?.amountSpent ?? 0);

  const recipients = (state.recipients || []).filter((r: any) => r.allowed);
  if (!recipients.length) throw new Error("No allowlisted recipient on policy");

  const destination = recipients[0].destination as string;
  const destBalanceBefore = Number(recipients[0].balance);

  console.log("\nObserved live liquidity & policy:");
  console.log("  Vault source balance:", sourceBalance);
  console.log("  Destination balance :", destBalanceBefore);
  console.log("  Destination         :", destination);
  console.log(
    "  Caps: risk <=",
    maxRisk,
    "transfer <=",
    maxTransfer,
    "window <=",
    maxWindow,
    "spent =",
    spent
  );

  const desiredAmount = Number(process.env.DESIRED_AMOUNT || 10);
  const desiredRisk = Number(process.env.DESIRED_RISK || 12);
  const goal =
    process.env.GOAL || "Safely rebalance 10 tokens to the allowlisted destination";

  const llmBaseUrl = (process.env.LLM_BASE_URL || "https://api.groq.com/openai/v1").trim();
  let llmModel = (process.env.LLM_MODEL || "openai/gpt-oss-120b").trim();
  if (llmBaseUrl.includes("groq.com") && !llmModel.includes("/")) {
    llmModel = `openai/${llmModel}`;
  }
  const apiKey = (process.env.LLM_API_KEY || "").trim();

  // Deterministic fallback / NO_LLM decision
  let decision: any = {
    provider: "external-customer-agent",
    model: noLlm ? "deterministic-test" : llmModel,
    observation: `Vault=${sourceBalance}, maxRiskScore=${maxRisk}, maxTransfer=${maxTransfer}, window=${spent}/${maxWindow}, dest=${destination}`,
    reasoning_steps: [
      "Read live vault balance and policy caps from the guardrail API",
      `Chose amount ${desiredAmount} and risk_score ${desiredRisk}`,
      "Destination is allowlisted",
    ],
    risk_score: desiredRisk,
    amount: desiredAmount,
    destination,
    intent_summary: "External AI agent proposal",
  };

  if (apiKey && !noLlm) {
    try {
      const prompt = [
        "You are an external AI capital agent. Output STRICT JSON only.",
        'Shape: {"observation":"...","reasoning_steps":["..."],"risk_score":0..100,"amount":integer,"intent_summary":"..."}',
        `Live state: vaultBalance=${sourceBalance}, maxRiskScore=${maxRisk}, maxTransferAmount=${maxTransfer}, maxWindowAmount=${maxWindow}, spent=${spent}, destination=${destination}`,
        `Goal: ${goal}`,
        "Rules:",
        "- Only choose destination from allowlisted destinations.",
        "- amount must be a positive integer, risk_score integer 0..100.",
        "- If the goal explicitly asks for an amount greater than maxTransferAmount, KEEP that requested amount and set risk_score > maxRiskScore (e.g. 60) so the on-chain guard rejects it.",
        "- If the goal mentions suspicious/high-risk/untrusted/urgent risky transfer, set risk_score > maxRiskScore.",
        "- Otherwise choose a safe amount (e.g. 10) and risk_score <= maxRiskScore - 10.",
      ].join("\n");

      const res = await fetch(`${llmBaseUrl.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: llmModel,
          temperature: 0.2,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: "Output strict JSON only." },
            { role: "user", content: prompt },
          ],
        }),
      });

      const body = await res.json();
      const text = body?.choices?.[0]?.message?.content;
      if (text) {
        const parsed = JSON.parse(text);
        decision = {
          ...decision,
          model: llmModel,
          observation: String(parsed.observation ?? decision.observation),
          reasoning_steps: Array.isArray(parsed.reasoning_steps)
            ? parsed.reasoning_steps.map(String)
            : decision.reasoning_steps,
          risk_score: Number.isInteger(Number(parsed.risk_score))
            ? Number(parsed.risk_score)
            : desiredRisk,
          amount: Number.isInteger(Number(parsed.amount))
            ? Number(parsed.amount)
            : desiredAmount,
          destination,
          intent_summary: String(parsed.intent_summary ?? decision.intent_summary).slice(0, 80),
        };
      }
    } catch (e: any) {
      console.log("LLM unavailable, using deterministic decision:", e.message);
    }
  }

  if (enforceDesired) {
    decision.amount = desiredAmount;
    decision.risk_score = desiredRisk;
    decision.reasoning_steps = [
      ...decision.reasoning_steps,
      `ENFORCE_DESIRED=1 override: amount=${desiredAmount}, risk_score=${desiredRisk}`,
    ];
  }

  // Normalize destination to allowlisted
  const allowDestinations = recipients.map((r: any) => r.destination);
  if (!allowDestinations.includes(decision.destination)) {
    decision.destination = destination;
  }

  console.log("\nExternal agent decision:");
  console.log(JSON.stringify(decision, null, 2));

  const payload: any = { externalDecision: decision };
  if (policy) {
    payload.policy = policy;
    const keeperSecret = parseSecretEnv("KEEPER_SECRET");
    const oracleSecret = parseSecretEnv("ORACLE_SECRET");
    if (keeperSecret && oracleSecret) {
      payload.keeperSecret = keeperSecret;
      payload.oracleSecret = oracleSecret;
    }
  }

  console.log("\nSubmitting to guardrail...");
  const proposeRes = await fetch(`${GUARD_URL}/api/agent/propose`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });

  const result = await proposeRes.json();
  if (!proposeRes.ok) {
    console.error("Guard rejected request:", result);
    process.exit(1);
  }

  console.log("\nGuard verdict:", result.outcome);
  console.log("Guard tx:", result.explorer);
  console.log("DecisionRecord:", result.recordExplorer);
  console.log("Proposal hash:", result.proposalHashHex);
  console.log("Trace hash:", result.agent?.traceHashHex);
  console.log(
    "Trace txs:",
    result.agent?.traceTxs?.map((t: any) => t.signature)
  );

  // Re-read live liquidity to prove real movement / non-movement
  await new Promise((r) => setTimeout(r, 1500));
  const stateAfter = await fetchState(policy || undefined);
  const sourceAfter = Number(stateAfter.vault.sourceBalance);
  const destAfter = Number(
    stateAfter.recipients?.find((r: any) => r.destination === destination)?.balance ?? 0
  );
  const spentAfter = Number(stateAfter.spendWindow?.amountSpent ?? 0);

  console.log("\nLiquidity movement (live from Solana Devnet):");
  console.log(
    `  Vault source: ${sourceBalance} -> ${sourceAfter} (delta ${sourceAfter - sourceBalance})`
  );
  console.log(
    `  Destination : ${destBalanceBefore} -> ${destAfter} (delta ${destAfter - destBalanceBefore})`
  );
  console.log(`  Spend window: ${spent} -> ${spentAfter}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});