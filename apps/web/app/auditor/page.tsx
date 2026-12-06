'use client'

import { useState, useEffect, useMemo } from 'react'
import { formatFee } from './format'
import type { Stage } from '@euthyna/verifier'
import limits from '../../content/claim-limits.md'
import { inspect, loadEvidence, tokenDecimals, type Evidence, type Verification } from './evidence'

const explorer = 'https://sepolia.etherscan.io'

function Local({ evidence }: { evidence: Evidence | null }) {
  return evidence?.manifest.chainId === 31337 ? (
    <span className="label local">LOCAL ANVIL EVIDENCE</span>
  ) : null
}
function StageRow({ index, name, stage }: { index: number; name: string; stage?: Stage }) {
  return (
    <li data-stage={index}>
      <div className="stageRow">
        <span className="step">Stage {index}</span>
        <span>{name}</span>
        <strong className={'status ' + (stage?.status ?? 'pending')}>{stage?.status ?? 'Checking'}</strong>
      </div>
      {!!stage?.failures.length && (
        <ul className="failures">
          {stage.failures.map((f) => (
            <li key={f.code + f.subject}>
              <b>{f.code}</b> <span>{f.subject}</span>
            </li>
          ))}
        </ul>
      )}
      {stage?.reason && <p className="note">{stage.reason}</p>}
    </li>
  )
}
function Order({
  number,
  evidence,
  decimals,
  rogue = false,
}: {
  number: 1 | 4
  evidence: Evidence | null
  decimals: number | null
  rogue?: boolean
}) {
  const [tamper, setTamper] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<Verification & { sample: string }>()
  const [error, setError] = useState('')
  const sample = rogue
    ? 'rogue-authority-bundle.json'
    : tamper
      ? 'order1-beta-resigned-tamper.json'
      : 'order' + number + '.json'
  useEffect(() => {
    const request = new AbortController()
    let active = true
    setResult(undefined)
    setError('')
    if (evidence && (!rogue || attempt)) {
      inspect(evidence, number, sample, request.signal)
        .then((value) => {
          if (active) setResult({ ...value, sample })
        })
        .catch((err) => {
          if (active) setError(String(err.message ?? err))
        })
    }
    return () => {
      request.abort()
      active = false
    }
  }, [number, evidence, sample, rogue, attempt])
  const current = result?.sample === sample ? result : undefined
  const r = current?.report,
    fee = r?.fees.agreedFee.baseUnits
  const feeSource = decimals === null ? '(manifest)' : '(RPC)'
  return (
    <section
      className={'card order' + (rogue ? ' rogue' : '')}
      data-evidence={current?.sample}
      data-panel={rogue ? 'rogue' : 'order' + number}
    >
      <div className="cardHead">
        <h2>{rogue ? 'Rogue authority' : 'Order #' + number}</h2>
        <Local evidence={evidence} />
      </div>
      {rogue ? (
        <div className="actionRow">
          <p>Check an Order #1 mandate signed by an unpinned account.</p>
          <button disabled={!evidence} onClick={() => setAttempt((n) => n + 1)}>
            Verify rogue bundle
          </button>
        </div>
      ) : (
        <div className="orderMeta">
          <div>
            <span className="label">Agreed fee</span>
            <div className="amount">
              {fee && evidence ? formatFee(fee, decimals, evidence.manifest.paymentTokenDecimals) : '…'}{' '}
              <small>mUSDC {fee && feeSource}</small>
            </div>
          </div>
          {fee && <span className="mono muted">{fee} base units</span>}
        </div>
      )}
      {!rogue && !error && evidence && (
        <details key={sample} className="fees" data-pending={r ? undefined : true}>
          <summary tabIndex={0}>Fee breakdown</summary>
          {r && (
            <dl>
              {(
                [
                  ['Mandate cap', 'maxFee'],
                  ['Alpha quote', 'alphaFee'],
                  ['Beta quote', 'betaFee'],
                  ['Invoiced fee', 'invoicedFee'],
                ] as const
              ).map(([label, key]) => (
                <div key={key}>
                  <dt>{label}</dt>
                  <dd>
                    {formatFee(r.fees[key].baseUnits, decimals, evidence.manifest.paymentTokenDecimals)} mUSDC{' '}
                    {feeSource}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </details>
      )}
      {!rogue && evidence?.manifest.chainId === 11155111 && (
        <a className="explorer" href={explorer + '/tx/' + evidence.settlements['order' + number + '.json']}>
          Settlement transaction
        </a>
      )}
      {error && <p role="alert">{error}</p>}
      {(!rogue || attempt > 0) && (
        <div aria-live="polite">
          <ol className="stages">
            <StageRow index={1} name="Signatures" stage={r?.stage1} />
            <StageRow index={2} name="Record links and policy" stage={r?.stage2} />
            <StageRow index={3} name="Chain confirmation" stage={r?.stage3} />
          </ol>
          {current?.localLine && <p className="localResult">{current.localLine}</p>}
          {current?.chainLine && (
            <p className={r?.stage3.status === 'FAIL' ? 'badResult' : 'cachedResult'}>{current.chainLine}</p>
          )}
          {current?.playback && <p className="note">{current.playback}</p>}
        </div>
      )}
      {!rogue && number === 1 && (
        <label className="toggle">
          <input type="checkbox" checked={tamper} onChange={(ev) => setTamper(ev.target.checked)} />
          <span>Use re-signed verdict</span>
        </label>
      )}
    </section>
  )
}

function CopyAddress({ name, address, sepolia }: { name: string; address: string; sepolia: boolean }) {
  const [message, setMessage] = useState('')
  async function copy() {
    try {
      await navigator.clipboard.writeText(address)
      setMessage('Copied')
    } catch {
      setMessage('Select the address to copy it.')
    }
  }
  return (
    <dd>
      {sepolia ? <a className="explorer" href={explorer + '/address/' + address}>{address}</a> : <span>{address}</span>}
      <button className="copy" aria-label={'Copy ' + name + ' address'} onClick={copy}>
        Copy
      </button>
      <span role="status">{message}</span>
    </dd>
  )
}

export default function Auditor() {
  const [source, setSource] = useState<Evidence | null>(null)
  const [outage, setOutage] = useState(false)
  const evidence = useMemo(() => outage && source ? { ...source, urls: [] } : source, [outage, source])
  const [decimals, setDecimals] = useState<number | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    loadEvidence()
      .then((value) => {
        if (active) setSource(value)
      })
      .catch((err) => {
        if (active) setError(String(err.message ?? err))
      })
    return () => {
      active = false
    }
  }, [])
  useEffect(() => {
    const request = new AbortController()
    setDecimals(null)
    if (evidence) tokenDecimals(evidence, request.signal).then(value => {
      if (!request.signal.aborted) setDecimals(value)
    }).catch(err => {
      if (!request.signal.aborted) setError(String(err.message ?? err))
    })
    return () => request.abort()
  }, [evidence])
  const m = evidence?.manifest
  const addresses = m
    ? [
        ['Settlement vault', m.settlementVault],
        ['Payment token', m.mockUSDC],
        ['Bank authority', m.bankAuthority],
        ['Release authority', m.releaseAuthority],
        ['Buyer agent', m.buyerAgent],
        ['Alpha signer', m.providers.alpha.signer],
        ['Alpha payout', m.providers.alpha.payoutRecipient],
        ['Beta signer', m.providers.beta.signer],
        ['Beta payout', m.providers.beta.payoutRecipient],
      ]
    : []
  const [heading, ...body] = limits.trim().split('\n')
  return (
    <>
      <header>
        <div className="bar">
          <a className="brand" href="#orders">
            <span aria-hidden="true">✓</span> Settlement auditor
          </a>
          <nav aria-label="Sections">
            <a href="#orders">Orders</a>
            <a href="#manifest">Manifest</a>
            <a href="#surfaces">Surfaces</a>
          </nav>
        </div>
      </header>
      <main>
        <div className="intro">
          <div>
            <h1>Record verification</h1>
            <p>Check each agent's signed records, the links between them and their anchor on Sepolia.</p>
            <label className="toggle">
              <input type="checkbox" checked={outage} onChange={ev => setOutage(ev.target.checked)} />
              <span>Simulate RPC outage</span>
            </label>
          </div>
          {m && (
            <div className="network">
              <span className="dot" />
              Chain <b>{m.chainId}</b>
            </div>
          )}
        </div>
        {error && <p role="alert">{error}</p>}
        <div id="orders" className="grid">
          <Order number={1} evidence={evidence} decimals={decimals} />
          <Order number={4} evidence={evidence} decimals={decimals} />
        </div>
        <Order number={1} evidence={evidence} decimals={decimals} rogue />
        <section className="card" id="manifest">
          <div className="cardHead">
            <h2>Pinned manifest</h2>
            <Local evidence={evidence} />
          </div>
          {m && (
            <p className="note">
              Payment token decimals · <b>{decimals ?? m.paymentTokenDecimals}</b> (
              {decimals === null ? 'manifest' : 'RPC'})
            </p>
          )}
          <dl className="addresses">
            {addresses.map(([name, address]) => (
              <div key={name}>
                <dt>{name}</dt>
                <CopyAddress name={name} address={address} sepolia={m?.chainId === 11155111} />
              </div>
            ))}
          </dl>
        </section>
        <section className="card" id="surfaces">
          <div className="cardHead">
            <h2>What each surface reveals</h2>
            <Local evidence={evidence} />
          </div>
          <ul className="surfaces">
            <li>
              Sepolia calldata reveals addresses, amounts, timestamps and salted commitments, and conceals
              every field name, value and the verdict.
            </li>
            <li>
              The audit bundle opens the field names, fees and verdict, and conceals all nine values and value
              salts.
            </li>
            <li>The provider delivery reveals at most two values to the selected provider alone.</li>
          </ul>
        </section>
        <section className="card">
          <div className="cardHead">
            <h2>{heading.replace(/^#\s+/, '')}</h2>
            <Local evidence={evidence} />
          </div>
          {body.join('\n').trim() && <div className="claimText">{body.join('\n').trim()}</div>}
        </section>
      </main>
    </>
  )
}
