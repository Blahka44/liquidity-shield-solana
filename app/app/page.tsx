"use client";
import { useCallback, useEffect, useState } from "react";
import type { CSSProperties, ReactNode } from "react";

type Recipient = {
  destination: string;
  allowed: boolean;
  balance: string;
  recipientConfig?: string;
  mint?: string | null;
};

type Tenant = {
  authority: string;
  keeper: string;
  oracle: string;
  authoritySecret: number[];
  keeperSecret: number[];
  oracleSecret: number[];
  policy: string;
  keeperConfig: string;
  vault: string;
  vaultAuthority: string;
  sourceTokenAccount: string;
  mint: string;
  destination: string;
  recipientConfig: string;
  riskConfig: string;
  config: any;
};

const LS_KEY = "ls_custom_tenant_v1";
const POLL_MS = 30_000;

export default function Home() {
  const [state, setState] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [tenant, setTenant] = useState<Tenant | null>(null);
  const [activePolicy, setActivePolicy] = useState<string>("");
  const [dest, setDest] = useState<string>("");
  const [lastUpdated, setLastUpdated] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(false);

  const [proposal, setProposal] = useState({
    provider: "external-ai-agent",
    model: "customer-agent-v1",
    risk_score: 12,
    amount: 10,
    observation: "Agent observed live vault balance and policy caps.",
    reasoning:
      "1. Read vault balance and caps\n2. Amount within per-tx limit\n3. Destination is allowlisted",
  });
  const [submitBusy, setSubmitBusy] = useState(false);
  const [result, setResult] = useState<any>(null);

  const [traceView, setTraceView] = useState<any>(null);
  const [traceBusy, setTraceBusy] = useState(false);

  const [obForm, setObForm] = useState({
    maxRiskScore: 50,
    maxTransferAmount: 20,
    maxWindowAmount: 100,
    windowSeconds: 3600,
    mintSupply: 1000,
  });
  const [obBusy, setObBusy] = useState(false);
  const [showObForm, setShowObForm] = useState(false);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (raw) {
        const t: Tenant = JSON.parse(raw);
        setTenant(t);
        setActivePolicy(t.policy);
      }
    } catch {}
  }, []);

  const loadState = useCallback(
    async (policyOverride?: string, force = false) => {
      setLoading(true);
      try {
        const pol = policyOverride !== undefined ? policyOverride : activePolicy;
        const params = new URLSearchParams();
        if (pol) params.set("policy", pol);
        if (force) params.set("force", "1");
        const qs = params.toString() ? `?${params.toString()}` : "";

        const r = await fetch(`/api/state${qs}`, { cache: "no-store" });
        const text = await r.text();
        let data: any;
        try {
          data = JSON.parse(text);
        } catch {
          throw new Error(
            `State returned non-JSON (${r.status}): ${text.slice(0, 120)}`
          );
        }
        if (!r.ok) throw new Error(data.error ?? "state fetch failed");

        // Keep previous state if we already have it and the new state is stale
        if (data.stale && state) {
          setWarning(data.warning ?? "RPC rate limit hit — showing cached data");
          setLastUpdated(new Date().toLocaleTimeString());
          return;
        }

        setState(data);
        setWarning(data.warning ?? null);
        setLastUpdated(new Date().toLocaleTimeString());

        const recs: Recipient[] = data.recipients ?? [];
        const first = recs[0]?.destination ?? "";
        setDest((prev) => {
          if (!first) return "";
          return recs.some((rec) => rec.destination === prev) ? prev : first;
        });
        setError(null);
      } catch (e: any) {
        // Do NOT wipe state — keep showing the last good on-chain data.
        setError(e.message);
      } finally {
        setLoading(false);
      }
    },
    [activePolicy, state]
  );

  // Load immediately and then poll every 30s while the tab is visible.
  useEffect(() => {
    loadState();
    const id = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        loadState();
      }
    }, POLL_MS);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePolicy]);

  async function submitProposal(e: React.FormEvent) {
    e.preventDefault();
    setSubmitBusy(true);
    setError(null);
    setResult(null);
    setTraceView(null);
    try {
      const steps = proposal.reasoning
        .split(/\n+/)
        .map((s) => s.trim())
        .filter(Boolean);

      const payload: any = {
        externalDecision: {
          provider: proposal.provider || "external-ai-agent",
          model: proposal.model || "customer-agent-v1",
          risk_score: Number(proposal.risk_score),
          amount: Number(proposal.amount),
          destination: dest,
          observation: proposal.observation || "External agent proposal",
          reasoning_steps: steps.length ? steps : ["Agent proposed transfer"],
          intent_summary: (proposal.observation || "agent transfer").slice(0, 80),
        },
      };

      if (activePolicy && tenant && activePolicy === tenant.policy) {
        payload.policy = tenant.policy;
        payload.keeperSecret = tenant.keeperSecret;
        payload.oracleSecret = tenant.oracleSecret;
      }

      const r = await fetch("/api/agent/propose", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const text = await r.text();
      let data: any;
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error(`Guard returned non-JSON (${r.status}): ${text.slice(0, 200)}`);
      }
      if (!r.ok) throw new Error(data.error ?? "proposal failed");
      setResult(data);
      await loadState(undefined, true); // force refresh after a decision
    } catch (e: any) {
      setError(e.message);
    } finally {
      setSubmitBusy(false);
    }
  }

  async function verifyTraceFor(proposalHashHex: string, txs?: string[]) {
    setTraceBusy(true);
    setError(null);
    setTraceView(null);
    try {
      const params = new URLSearchParams({ proposalHash: proposalHashHex });
      if (txs?.length) params.set("txs", txs.join(","));
      if (tenant && activePolicy === tenant.policy) params.set("keeper", tenant.keeper);
      const r = await fetch(`/api/trace?${params.toString()}`);
      const data = await r.json();
      if (!r.ok) throw new Error(data.error ?? "trace verification failed");
      setTraceView(data);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setTraceBusy(false);
    }
  }

  async function createTestPolicy(e: React.FormEvent) {
    e.preventDefault();
    setObBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/onboard", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(obForm),
      });
      const text = await r.text();
      let data: any;
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error(`Onboard non-JSON (${r.status}): ${text.slice(0, 200)}`);
      }
      if (!r.ok) throw new Error(data.error ?? "onboard failed");

      const t: Tenant = {
        authority: data.authority,
        keeper: data.keeper,
        oracle: data.oracle,
        authoritySecret: data.authoritySecret,
        keeperSecret: data.authoritySecret,
        oracleSecret: data.oracleSecret,
        policy: data.policy,
        keeperConfig: data.keeperConfig,
        vault: data.vault,
        vaultAuthority: data.vaultAuthority,
        sourceTokenAccount: data.sourceTokenAccount,
        mint: data.mint,
        destination: data.destination,
        recipientConfig: data.recipientConfig,
        riskConfig: data.riskConfig,
        config: data.config,
      };

      localStorage.setItem(LS_KEY, JSON.stringify(t));
      setTenant(t);
      setActivePolicy(t.policy);
      setDest(t.destination);
      setShowObForm(false);
      await loadState(t.policy, true);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setObBusy(false);
    }
  }

  function switchPolicy(policy: string, defaultDest?: string) {
    setActivePolicy(policy);
    setResult(null);
    setTraceView(null);
    setError(null);
    if (defaultDest) setDest(defaultDest);
    loadState(policy, true);
  }

  function forgetMyPolicy() {
    localStorage.removeItem(LS_KEY);
    setTenant(null);
    setActivePolicy("");
    setDest("");
    setResult(null);
    setTraceView(null);
    loadState("", true);
  }

  function downloadMyKeys() {
    if (!tenant) return;
    const blob = new Blob([JSON.stringify(tenant, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `liquidity-shield-tenant-${tenant.policy.slice(0, 8)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const maxRisk = state ? Number(state.policy.maxRiskScore) : 50;
  const maxTransfer = state ? Number(state.riskConfig.maxTransferAmount) : 20;
  const maxWindow = state ? Number(state.riskConfig.maxWindowAmount) : 100;
  const spent = state?.spendWindow ? Number(state.spendWindow.amountSpent) : 0;

  const endpoint =
    typeof window !== "undefined"
      ? `${window.location.origin}/api/agent/propose`
      : "https://liquidity-shield-demo.vercel.app/api/agent/propose";

  const failureReason = getRejectionReason(
    result,
    maxRisk,
    maxTransfer,
    maxWindow,
    spent,
    state?.recipients ?? [],
    dest
  );

  const curlSnippet = `curl -X POST ${endpoint} \\
  -H 'content-type: application/json' \\
  -d '{
    "externalDecision": {
      "provider": "my-ai-agent",
      "model": "${proposal.model}",
      "risk_score": ${proposal.risk_score},
      "amount": ${proposal.amount},
      "destination": "${dest || "<allowlisted-destination>"}",
      "observation": "${proposal.observation.replace(/"/g, '\\"')}",
      "reasoning_steps": ${JSON.stringify(
        proposal.reasoning.split(/\n+/).map((s) => s.trim()).filter(Boolean)
      )}
    }${
    activePolicy
      ? `,\n    "policy": "${activePolicy}",\n    "keeperSecret": ${JSON.stringify(
          tenant?.keeperSecret ?? []
        )},\n    "oracleSecret": ${JSON.stringify(tenant?.oracleSecret ?? [])}`
      : ""
  }
  }'`;

  return (
    <main style={{ maxWidth: 980, margin: "32px auto", padding: "0 16px", color: "#111" }}>
      <header style={{ marginBottom: 24 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <h1 style={{ fontSize: 28, fontWeight: 800, margin: 0 }}>Liquidity Shield</h1>
          <span style={badge}>Devnet</span>
          <span style={{ fontSize: 12, color: "#666", marginLeft: "auto" }}>
            {state
              ? `Policy ${short(state.policy.pda)} · updated ${lastUpdated}${loading ? " · refreshing…" : ""}`
              : loading
              ? "Loading live state…"
              : ""}
          </span>
        </div>
        <p style={{ fontSize: 18, fontWeight: 600, margin: "10px 0 4px" }}>
          Protect your AI agent&apos;s transactions.
        </p>
        <p style={{ color: "#444", margin: 0, lineHeight: 1.5 }}>
          Connect an agent. Define its spending permissions. Prevent unauthorized transactions.
          Your agent can only propose transfers — the on-chain guard evaluates rules before
          execution and records every decision.
        </p>

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 14 }}>
          <button
            type="button"
            style={activePolicy === "" ? btn : btnGhost}
            onClick={() => switchPolicy("")}
          >
            Demo Policy
          </button>
          {tenant && (
            <button
              type="button"
              style={activePolicy === tenant.policy ? btn : btnGhost}
              onClick={() => switchPolicy(tenant.policy, tenant.destination)}
            >
              My Test Policy ({tenant.policy.slice(0, 6)}…{tenant.policy.slice(-4)})
            </button>
          )}
          {!tenant && (
            <button
              type="button"
              style={btnGhost}
              onClick={() => setShowObForm((v) => !v)}
            >
              {showObForm ? "Close test policy setup" : "Create a test policy on Devnet"}
            </button>
          )}
        </div>
      </header>

      {warning && (
        <div
          style={{
            padding: "8px 12px",
            borderRadius: 8,
            border: "1px solid #fde68a",
            background: "#fffbeb",
            color: "#92400e",
            fontSize: 13,
            marginBottom: 12,
          }}
        >
          {warning}
        </div>
      )}

      {error && <pre style={errorBox}>{error}</pre>}

      {!tenant && showObForm && (
        <section style={sectionBox}>
          <h2 style={{ marginTop: 0, fontSize: 18 }}>Create a test policy on Devnet</h2>
          <p style={{ fontSize: 13, color: "#444", marginTop: 0 }}>
            Creates your own on-chain Policy, PDA Vault, RiskConfig, allowlist, and 1,000 test SPL
            tokens on Devnet (~10s). Ephemeral Devnet keys stay in this browser only.
          </p>
          <form onSubmit={createTestPolicy} style={{ display: "grid", gap: 10 }}>
            <div style={grid4}>
              <label style={labelSm}>
                Max Risk Score
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={obForm.maxRiskScore}
                  onChange={(e) =>
                    setObForm({ ...obForm, maxRiskScore: Number(e.target.value) })
                  }
                  style={input}
                />
              </label>
              <label style={labelSm}>
                Max Transfer / tx
                <input
                  type="number"
                  min={1}
                  value={obForm.maxTransferAmount}
                  onChange={(e) =>
                    setObForm({ ...obForm, maxTransferAmount: Number(e.target.value) })
                  }
                  style={input}
                />
              </label>
              <label style={labelSm}>
                Max Rolling Window
                <input
                  type="number"
                  min={obForm.maxTransferAmount}
                  value={obForm.maxWindowAmount}
                  onChange={(e) =>
                    setObForm({ ...obForm, maxWindowAmount: Number(e.target.value) })
                  }
                  style={input}
                />
              </label>
              <label style={labelSm}>
                Window Seconds
                <input
                  type="number"
                  min={1}
                  value={obForm.windowSeconds}
                  onChange={(e) =>
                    setObForm({ ...obForm, windowSeconds: Number(e.target.value) })
                  }
                  style={input}
                />
              </label>
            </div>
            <div>
              <button type="submit" disabled={obBusy} style={btn}>
                {obBusy
                  ? "Creating policy + vault on Devnet… (~10s)"
                  : "Create test policy"}
              </button>
            </div>
          </form>
        </section>
      )}

      <section style={sectionBox}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
          }}
        >
          <h2 style={{ margin: 0, fontSize: 19 }}>1. Your agent proposes an action</h2>
          <span style={{ fontSize: 13, color: "#555" }}>
            Policy caps: risk ≤ <strong>{maxRisk}</strong> · amount ≤{" "}
            <strong>{maxTransfer}</strong> · window{" "}
            <strong>
              {spent}/{maxWindow}
            </strong>
          </span>
        </div>
        <p style={{ fontSize: 13, color: "#555", margin: "6px 0 14px" }}>
          External AI agent sends its proposed transfer + reasoning. It does{" "}
          <strong>not</strong> have vault signing authority — the guard evaluates independently.
        </p>

        <form onSubmit={submitProposal} style={{ display: "grid", gap: 12 }}>
          <div style={grid4}>
            <label style={labelSm}>
              Agent / Model label
              <input
                value={proposal.model}
                onChange={(e) => setProposal({ ...proposal, model: e.target.value })}
                style={input}
              />
            </label>
            <label style={labelSm}>
              Risk score (0–100)
              <input
                type="number"
                min={0}
                max={100}
                value={proposal.risk_score}
                onChange={(e) =>
                  setProposal({ ...proposal, risk_score: Number(e.target.value) })
                }
                style={input}
              />
            </label>
            <label style={labelSm}>
              Amount (token base units)
              <input
                type="number"
                min={1}
                value={proposal.amount}
                onChange={(e) =>
                  setProposal({ ...proposal, amount: Number(e.target.value) })
                }
                style={input}
              />
            </label>
            <label style={labelSm}>
              Destination (allowlisted)
              <select
                value={dest}
                onChange={(e) => setDest(e.target.value)}
                style={input}
                disabled={!state?.recipients?.length}
              >
                {(state?.recipients ?? []).map((r: Recipient) => (
                  <option key={r.destination} value={r.destination}>
                    {short(r.destination)} (bal {r.balance})
                  </option>
                ))}
              </select>
            </label>
          </div>

          <label style={labelSm}>
            Agent observation
            <input
              value={proposal.observation}
              onChange={(e) =>
                setProposal({ ...proposal, observation: e.target.value })
              }
              style={input}
            />
          </label>

          <label style={labelSm}>
            Reasoning steps (one per line — anchored on-chain in Memo txs)
            <textarea
              rows={3}
              value={proposal.reasoning}
              onChange={(e) => setProposal({ ...proposal, reasoning: e.target.value })}
              style={{ ...input, fontFamily: "ui-monospace, monospace" }}
            />
          </label>

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="submit" disabled={submitBusy} style={btn}>
              {submitBusy ? "Evaluating on-chain…" : "Evaluate proposal against guard"}
            </button>
            <button
              type="button"
              style={btnGhost}
              onClick={() =>
                setProposal({
                  ...proposal,
                  risk_score: 12,
                  amount: Math.min(10, maxTransfer),
                  observation: "Agent observed live vault balance and policy caps.",
                  reasoning:
                    "1. Read vault balance and caps\n2. Amount within per-tx limit\n3. Destination is allowlisted",
                })
              }
            >
              Safe transfer (10)
            </button>
            <button
              type="button"
              style={btnGhost}
              onClick={() =>
                setProposal({
                  ...proposal,
                  risk_score: Math.max(60, maxRisk + 5),
                  amount: Math.max(25, maxTransfer + 5),
                  observation: "Agent requested a transfer exceeding configured limits.",
                  reasoning:
                    "1. Requested amount exceeds maxTransferAmount\n2. Risk score exceeds maxRiskScore\n3. Expect on-chain guard rejection",
                })
              }
            >
              Over-cap transfer (25)
            </button>
          </div>
        </form>
      </section>

      {result && (
        <section style={sectionBox}>
          <h2 style={{ margin: 0, fontSize: 19 }}>
            2. Guard evaluation &amp; enforcement result
          </h2>

          <div
            style={{
              marginTop: 12,
              padding: "12px 14px",
              borderRadius: 8,
              border:
                result.outcome === "EXECUTED"
                  ? "1px solid #86efac"
                  : "1px solid #fca5a5",
              background: result.outcome === "EXECUTED" ? "#f0fdf4" : "#fff5f5",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 12,
              flexWrap: "wrap",
            }}
          >
            <div>
              <div style={{ fontSize: 12, textTransform: "uppercase", color: "#555" }}>
                Enforcement result
              </div>
              <div
                style={{
                  fontSize: 24,
                  fontWeight: 800,
                  color: result.outcome === "EXECUTED" ? "#137333" : "#b3261e",
                }}
              >
                {result.outcome === "EXECUTED"
                  ? "Transaction executed"
                  : "Transaction rejected"}
              </div>
            </div>
            <div style={{ fontSize: 13, color: "#444", maxWidth: 460 }}>
              {result.outcome === "EXECUTED"
                ? `Guard passed. PDA vault released ${result.amount} token units to the allowlisted destination.`
                : failureReason}
            </div>
          </div>

          <div
            style={{
              marginTop: 14,
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
              gap: 8,
            }}
          >
            <CheckRow
              label="Recipient authorization"
              passed={isRecipientAllowed(state?.recipients ?? [], result.destination)}
              detail="Allowlisted destination"
            />
            <CheckRow
              label="Maximum transaction amount"
              passed={Number(result.amount) <= maxTransfer}
              detail={`Proposed ${result.amount} / cap ${maxTransfer}`}
            />
            <CheckRow
              label="Rolling spending limit"
              passed={
                result.outcome === "EXECUTED" ||
                spent + Number(result.amount) <= maxWindow
              }
              detail={`${spent} spent / window ${maxWindow}`}
            />
            <CheckRow
              label="Risk attestation & score"
              passed={
                Number(result.riskScore) <= maxRisk &&
                result.outcome === "EXECUTED"
              }
              detail={`Risk ${result.riskScore} / max ${maxRisk} · Ed25519 verified on-chain`}
            />
          </div>

          <p style={{ fontSize: 12, color: "#666", marginTop: 10, marginBottom: 0 }}>
            The Solana program — not the agent and not this UI — enforced the policy. The Ed25519
            risk-attestor signature and keeper signature were required for the transaction to reach
            this outcome.
          </p>
        </section>
      )}

      {result && (
        <section style={sectionBox}>
          <h2 style={{ margin: 0, fontSize: 19 }}>3. Verifiable decision receipt</h2>
          <p style={{ fontSize: 13, color: "#555", margin: "6px 0 12px" }}>
            Written on Solana Devnet by <code>guardedTransferV3</code>. Works for both executed and
            rejected decisions.
          </p>

          <Grid>
            <F
              label="DecisionRecordV3 PDA"
              v={result.decisionRecord}
              mono
              link={result.recordExplorer}
            />
            <F
              label="Guard transaction"
              v={result.txSignature}
              mono
              link={result.explorer}
            />
            <F
              label="Proposal hash (raw_input_hash)"
              v={result.proposalHashHex}
              mono
            />
            <F
              label="Reasoning trace hash"
              v={result.agent?.traceHashHex}
              mono
            />
            <F label="Risk / amount" v={`${result.riskScore} / ${result.amount}`} />
            <F label="Destination" v={result.destination} mono />
          </Grid>

          {result.agent?.traceTxs?.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <div style={{ fontSize: 12, color: "#666", textTransform: "uppercase" }}>
                On-chain Memo trace txs
              </div>
              <ul style={{ margin: "6px 0 0", paddingLeft: 18, fontSize: 13 }}>
                {result.agent.traceTxs.map((t: any) => (
                  <li key={t.signature}>
                    <a href={t.explorer} target="_blank" rel="noreferrer">
                      {t.signature}
                    </a>{" "}
                    (chunk {t.chunk})
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div style={{ marginTop: 14 }}>
            <button
              type="button"
              disabled={traceBusy}
              style={btnGhost}
              onClick={() =>
                verifyTraceFor(
                  result.proposalHashHex,
                  result.agent?.traceTxs?.map((t: any) => t.signature)
                )
              }
            >
              {traceBusy
                ? "Verifying from chain…"
                : "Verify reasoning trace from chain"}
            </button>
          </div>

          {traceView && (
            <div
              style={{
                marginTop: 12,
                padding: 12,
                borderRadius: 8,
                background: "#f0fdf4",
                border: "1px solid #86efac",
              }}
            >
              <div style={{ fontWeight: 700, color: "#137333" }}>
                Trace verified from Solana Memo txs:{" "}
                {String(traceView.verifiedOnHash)}
              </div>
              <p style={{ fontSize: 12, margin: "6px 0" }}>
                <strong>Recomputed hash:</strong> <code>{traceView.traceHashHex}</code>
              </p>
              <details>
                <summary style={{ cursor: "pointer", fontSize: 13 }}>
                  View reconstructed reasoning trace JSON
                </summary>
                <pre style={preBox}>{JSON.stringify(traceView.trace, null, 2)}</pre>
              </details>
            </div>
          )}
        </section>
      )}

      {state && (
        <section style={sectionBox}>
          <h2 style={{ margin: 0, fontSize: 18 }}>
            Rules &amp; protected vault (this policy)
          </h2>
          <Grid>
            <F
              label="Policy PDA"
              v={state.policy.pda}
              mono
              link={`https://explorer.solana.com/address/${state.policy.pda}?cluster=devnet`}
            />
            <F label="Owner / authority" v={state.policy.authority} mono />
            <F label="Max risk score" v={state.policy.maxRiskScore} />
            <F label="Max transfer / tx" v={state.riskConfig.maxTransferAmount} />
            <F
              label="Rolling window"
              v={`${state.riskConfig.maxWindowAmount} / ${state.riskConfig.windowSeconds}s`}
            />
            <F label="Spent in window" v={state.spendWindow?.amountSpent ?? "0"} />
            <F
              label="Risk attestor (Ed25519)"
              v={state.riskConfig.riskAttestor}
              mono
            />
            <F
              label="Vault PDA (PDA-owned)"
              v={state.vault.pda}
              mono
              link={`https://explorer.solana.com/address/${state.vault.pda}?cluster=devnet`}
            />
            <F
              label="Vault source token account"
              v={state.vault.sourceTokenAccount}
              mono
            />
            <F label="Vault source balance" v={state.vault.sourceBalance} />
            <F label="Mint" v={state.vault.mint} mono />
          </Grid>

          <h3 style={{ fontSize: 15, margin: "16px 0 6px" }}>
            Allowlisted destinations
          </h3>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <thead>
              <tr>
                <th align="left">Destination token account</th>
                <th align="left">Allowed</th>
                <th align="left">Balance</th>
              </tr>
            </thead>
            <tbody>
              {(state.recipients ?? []).map((r: Recipient) => (
                <tr key={r.destination}>
                  <td>
                    <a
                      href={`https://explorer.solana.com/address/${r.destination}?cluster=devnet`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <code>{r.destination}</code>
                    </a>
                  </td>
                  <td>{String(r.allowed)}</td>
                  <td>{r.balance}</td>
                </tr>
              ))}
            </tbody>
          </table>

          {tenant && activePolicy === tenant.policy && (
            <div
              style={{
                display: "flex",
                gap: 8,
                flexWrap: "wrap",
                marginTop: 14,
              }}
            >
              <button type="button" style={btnGhost} onClick={downloadMyKeys}>
                Download My Tenant Keys JSON (Devnet)
              </button>
              <button type="button" style={btnGhost} onClick={forgetMyPolicy}>
                Forget My Policy
              </button>
            </div>
          )}
        </section>
      )}

      <section style={sectionBox}>
        <h2 style={{ margin: 0, fontSize: 18 }}>Recent decisions (this policy)</h2>
        {state?.history?.length ? (
          <table
            style={{
              width: "100%",
              borderCollapse: "collapse",
              fontSize: 13,
              marginTop: 10,
            }}
          >
            <thead>
              <tr>
                <th align="left">Outcome</th>
                <th align="left">Risk</th>
                <th align="left">Amount</th>
                <th align="left">Record</th>
                <th align="left">Trace</th>
              </tr>
            </thead>
            <tbody>
              {state.history.slice(0, 20).map((h: any) => (
                <tr key={h.pda}>
                  <td
                    style={{
                      fontWeight: 700,
                      color: h.outcome === "EXECUTED" ? "#137333" : "#b3261e",
                    }}
                  >
                    {h.outcome}
                  </td>
                  <td>{h.riskScore}</td>
                  <td>{h.amount}</td>
                  <td>
                    <a
                      href={`https://explorer.solana.com/address/${h.pda}?cluster=devnet`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Explorer ↗
                    </a>
                  </td>
                  <td>
                    {h.proposalIdHex ? (
                      <button
                        type="button"
                        style={btnTiny}
                        onClick={() => verifyTraceFor(h.proposalIdHex)}
                      >
                        Verify trace
                      </button>
                    ) : (
                      "—"
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p style={{ fontSize: 13, color: "#666", marginBottom: 0 }}>
            No decisions yet.
          </p>
        )}
      </section>

      <section style={sectionBox}>
        <h2 style={{ margin: 0, fontSize: 18 }}>
          Connect your AI agent (one endpoint)
        </h2>
        <p style={{ fontSize: 13, color: "#444" }}>
          Your agent submits a proposed transfer + reasoning to{" "}
          <code>{endpoint}</code>. The guard signs and submits the real Solana transaction; the
          on-chain program enforces the rules. Your agent never holds vault authority. Check <code>result.outcome</code> — both <code>EXECUTED</code> and <code>REJECTED</code> return HTTP 200 with a real on-chain <code>DecisionRecordV3</code>. Demo/browser test policy: send <code>externalDecision</code> only (or ephemeral Devnet tenant keys). Production: keep keeper/oracle keys server-side; agents send only <code>externalDecision</code>.
        </p>
        <pre style={preBox}>{curlSnippet}</pre>
      </section>

      <footer style={{ margin: "24px 0 48px", fontSize: 12, color: "#666" }}>
        Program:{" "}
        <code>
          {state?.programId ?? "7mgbZq9YseuJpMhnRAthiz6t8i2iLVFgwG9gjkvhHRoH"}
        </code>
      </footer>
    </main>
  );
}

function getRejectionReason(
  result: any,
  maxRisk: number,
  maxTransfer: number,
  maxWindow: number,
  spent: number,
  recipients: Recipient[],
  destination: string
): string {
  if (!result) return "";
  const risk = Number(result.riskScore);
  const amount = Number(result.amount);
  if (amount > maxTransfer) {
    return `Proposed amount (${amount}) exceeded the configured transaction limit (${maxTransfer}). No tokens moved.`;
  }
  if (risk > maxRisk) {
    return `Risk score (${risk}) exceeded the configured policy limit (${maxRisk}). No tokens moved.`;
  }
  if (spent + amount > maxWindow) {
    return `Proposed transfer would exceed the rolling spending window (${spent} + ${amount} > ${maxWindow}). No tokens moved.`;
  }
  if (!isRecipientAllowed(recipients, destination)) {
    return "Recipient is not on the allowlist. No tokens moved.";
  }
  return "The on-chain guard rejected this transaction. No tokens moved.";
}

function isRecipientAllowed(recipients: Recipient[], destination: string): boolean {
  const r = recipients.find((x) => x.destination === destination);
  return Boolean(r && r.allowed);
}

function short(s: string) {
  return s.length > 12 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s;
}

function CheckRow({
  label,
  passed,
  detail,
}: {
  label: string;
  passed: boolean;
  detail: string;
}) {
  return (
    <div
      style={{
        padding: "8px 10px",
        borderRadius: 6,
        border: `1px solid ${passed ? "#bbf7d0" : "#fecaca"}`,
        background: passed ? "#f0fdf4" : "#fff5f5",
        fontSize: 13,
      }}
    >
      <div style={{ fontWeight: 700, color: passed ? "#137333" : "#b3261e" }}>
        {passed ? "PASS" : "BLOCK"} · {label}
      </div>
      <div style={{ fontSize: 12, color: "#555" }}>{detail}</div>
    </div>
  );
}

function Grid({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fill, minmax(230px, 1fr))",
        gap: 12,
      }}
    >
      {children}
    </div>
  );
}

function F({
  label,
  v,
  mono,
  link,
}: {
  label: string;
  v: any;
  mono?: boolean;
  link?: string;
}) {
  const content = String(v);
  return (
    <div>
      <div style={{ fontSize: 11, color: "#666", textTransform: "uppercase" }}>
        {label}
      </div>
      <div
        style={{
          fontSize: 13,
          fontFamily: mono ? "ui-monospace, monospace" : undefined,
          wordBreak: "break-all",
        }}
      >
        {link ? (
          <a href={link} target="_blank" rel="noreferrer">
            {content}
          </a>
        ) : (
          content
        )}
      </div>
    </div>
  );
}

const badge: CSSProperties = {
  fontSize: 12,
  padding: "2px 8px",
  borderRadius: 999,
  border: "1px solid #d0d7de",
  background: "#f6f8fa",
  color: "#444",
};

const sectionBox: CSSProperties = {
  border: "1px solid #d0d7de",
  borderRadius: 10,
  padding: 16,
  margin: "16px 0",
  background: "#fff",
};

const grid4: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
  gap: 10,
};

const labelSm: CSSProperties = {
  fontSize: 13,
  display: "grid",
  gap: 4,
};

const input: CSSProperties = {
  width: "100%",
  padding: 8,
  fontSize: 14,
  border: "1px solid #cbd5e1",
  borderRadius: 6,
  background: "#fff",
  color: "#111",
};

const btn: CSSProperties = {
  padding: "9px 14px",
  fontSize: 14,
  fontWeight: 600,
  cursor: "pointer",
  border: "1px solid #111",
  background: "#111",
  color: "#fff",
  borderRadius: 6,
};

const btnGhost: CSSProperties = {
  padding: "8px 12px",
  fontSize: 13,
  cursor: "pointer",
  border: "1px solid #111",
  background: "#fff",
  color: "#111",
  borderRadius: 6,
};

const btnTiny: CSSProperties = {
  padding: "4px 8px",
  fontSize: 12,
  cursor: "pointer",
  border: "1px solid #111",
  background: "#fff",
  color: "#111",
  borderRadius: 4,
};

const errorBox: CSSProperties = {
  color: "crimson",
  whiteSpace: "pre-wrap",
  background: "#fff5f5",
  padding: 12,
  borderRadius: 8,
  border: "1px solid #fecaca",
};

const preBox: CSSProperties = {
  whiteSpace: "pre-wrap",
  fontSize: 12,
  background: "#f6f8fa",
  padding: 10,
  borderRadius: 6,
  overflowX: "auto",
};