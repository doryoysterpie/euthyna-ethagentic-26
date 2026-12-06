import type { Metadata } from 'next'
import limits from '../content/claim-limits.md'
import settlements from '../public/evidence/settlements.json'

const repository = 'https://github.com/doryoysterpie/euthyna-ethagentic-26'
const explorer = 'https://sepolia.etherscan.io/tx/'
const title = 'A verifiable record for AI agents at banks, exchanges and fintechs.'
export const metadata: Metadata = { title, description: title }

export default function Home() {
  const [heading, ...body] = limits.trim().split('\n')
  return (
    <>
      <main className="landing">
        <section className="landingIntro">
          <h1>{title}</h1>
          <p>Euthyna records what an agent was allowed to reach, what was released to it and what it decided, and anchors that record outside the institution. An auditor can check it afterwards without access to the institution's systems. The record shows what was read, written and decided, and when. It does not show that the agent was right.</p>
          <a className="verifyLink" href={process.env.NEXT_PUBLIC_BASE_PATH + '/auditor/'}>
            Verify the two orders on Sepolia
          </a>
        </section>
        <section className="card">
          <h2>What this entry builds</h2>
          <p>One of the three planned agents runs end to end: a bank's rule-based purchasing agent, which engages an outside data provider and pays its fee in a test token on Sepolia. Every party signs its own records, the settlement is anchored on Sepolia, and <a href={process.env.NEXT_PUBLIC_BASE_PATH + '/auditor/'}>the auditor</a> checks both orders. The exchange's withdrawal-screening agent and the payment fintech's reporting agent are designed on the same record layer and are not built in this entry.</p>
        </section>
        <section className="card">
          <h2>What happened</h2>
          <ol className="settlements">
            <li><strong>Order #1.</strong> Beta won and was paid 4.00 mUSDC. <a href={explorer + settlements['order1.json']}>Order #1 transaction</a></li>
            <li><strong>Order #4.</strong> Alpha won and was paid 3.00 mUSDC. <a href={explorer + settlements['order4.json']}>Order #4 transaction</a></li>
            <li>The verifier passed Stages 1 to 3 for both orders.</li>
          </ol>
        </section>
        <section className="card">
          <h2>Run it yourself</h2>
          <p><a href={repository + process.env.NEXT_PUBLIC_README_RUN_ANCHOR}>Run the orders locally with the README.</a></p>
        </section>
        <section className="card">
          <h2>{heading.replace(/^#\s+/, '')}</h2>
          <p>{body.join('\n').trim()}</p>
        </section>
      </main>
      <footer className="landingFooter"><a href={repository}>Source repository</a></footer>
    </>
  )
}
