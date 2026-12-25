import { formatCnae } from "@wbz/core";
import type { CnpjRun } from "../services/cnpj.ts";
import { type FlashMessage, fmtDate, fmtNumber, Layout } from "./layout.tsx";
import { Badge, EmptyState, PageHeader } from "./ui.tsx";

export function CnpjPage(p: { runs: CnpjRun[]; values?: Record<string, string>; flash?: FlashMessage }) {
  const v = p.values ?? {};
  const waiting = p.runs.filter((r) => r.status === "pending").length;
  return (
    <Layout title="CNPJ data" active="/cnpj" flash={p.flash}>
      <PageHeader title="Receita Federal (CNPJ)" />
      <p>
        Finds companies by activity and city in the open CNPJ data, and fills in the age and size of the leads whose
        CNPJ is known. The files have about 8 GB, so the import runs on your computer:
      </p>
      <ol>
        <li>Create a selection below.</li>
        <li>
          Download one month of the{" "}
          <a href="https://www.gov.br/receitafederal/dados" rel="noopener noreferrer" target="_blank">
            open data files
          </a>
          : <code>Municipios.zip</code>, <code>Empresas0–9.zip</code> and <code>Estabelecimentos0–9.zip</code>. The
          partners file is not used: it is about people.
        </li>
        <li>
          Run <code>pnpm cnpj:import C:/caminho/2026-12</code>. It carries out every waiting selection at once
          {waiting ? ` (${waiting} now)` : ""}, and also works without one, to update the leads you have.
        </li>
      </ol>
      <form method="post" action="/cnpj" class="card">
        <h2>New selection</h2>
        <div class="grid">
          <label>
            Niche (as in your campaigns) *
            <input name="niche" required maxlength={120} value={v.niche ?? ""} placeholder="clínica odontológica" />
          </label>
          <label>
            Skip companies younger than (years)
            <input name="minYears" type="number" min={0} max={50} value={v.minYears ?? "1"} />
          </label>
          <label>
            At most this many leads *
            <input name="maxLeads" type="number" min={1} max={5000} required value={v.maxLeads ?? "300"} />
          </label>
        </div>
        <div class="grid">
          <label>
            CNAE codes, one per line *
            <textarea name="cnaes" class="short" required maxlength={1000} placeholder="8630-5/04">
              {v.cnaes ?? ""}
            </textarea>
          </label>
          <label>
            Cities with the UF, one per line *
            <textarea name="cities" class="short" required maxlength={4000} placeholder="Passo Fundo/RS">
              {v.cities ?? ""}
            </textarea>
          </label>
        </div>
        <label class="check">
          <input
            type="checkbox"
            name="withContactOnly"
            value="1"
            checked={v.niche == null || Boolean(v.withContactOnly)}
          />
          Only companies with an email or phone of their own
        </label>
        <label class="check">
          <input
            type="checkbox"
            name="headOfficeOnly"
            value="1"
            checked={v.niche == null || Boolean(v.headOfficeOnly)}
          />
          Only head offices, not branches
        </label>
        <p class="small muted">
          Only the main activity counts. MEIs and other sole traders are always left out: their record is a person's,
          not a company's. An email or phone that several companies share is ignored, because it is usually the
          accountant's.
        </p>
        <button type="submit">Save selection</button>
      </form>
      <h2>Selections</h2>
      {p.runs.length === 0 ? (
        <EmptyState>None yet.</EmptyState>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">Niche</th>
              <th scope="col">CNAE</th>
              <th scope="col">Cities</th>
              <th scope="col">Status</th>
              <th scope="col">Files</th>
              <th scope="col">Matched</th>
              <th scope="col">Left out</th>
              <th scope="col">New</th>
              <th scope="col">Known</th>
              <th scope="col">Review</th>
              <th scope="col">Opt-out</th>
              <th scope="col" />
            </tr>
          </thead>
          <tbody>
            {p.runs.map((r) => (
              <tr>
                <td>{r.niche}</td>
                <td class="small">{r.cnaes.map(formatCnae).join(", ")}</td>
                <td class="small">{r.cities.map((c) => `${c.name}/${c.state}`).join(", ")}</td>
                <td>
                  <Badge kind={r.status}>{r.status}</Badge>
                  {r.error && <div class="small">{r.error}</div>}
                  {r.finishedAt && <div class="small muted">{fmtDate(r.finishedAt)}</div>}
                </td>
                <td class="small">{r.dataset}</td>
                <td>{fmtNumber(r.matched)}</td>
                <td>{fmtNumber(r.skipped)}</td>
                <td>{fmtNumber(r.created)}</td>
                <td>{fmtNumber(r.merged)}</td>
                <td>{fmtNumber(r.review)}</td>
                <td>{fmtNumber(r.suppressed)}</td>
                <td>
                  {(r.status === "pending" || r.status === "failed") && (
                    <form method="post" action={`/cnpj/${r.id}/delete`} class="inline">
                      <button type="submit" class="secondary">
                        Remove
                      </button>
                    </form>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Layout>
  );
}
