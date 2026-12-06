import type { Metadata } from 'next'
import limits from '../content/claim-limits.md'
import settlements from '../public/evidence/settlements.json'

const repository = 'https://github.com/doryoysterpie/euthyna-ethagentic-26'
const explorer = 'https://sepolia.etherscan.io/tx/'
export const metadata: Metadata = { title: 'Euthyna' }

export default function Home() {
  const [heading, ...body] = limits.trim().split('\n')
  return (
    <>
      <main className="landing">
        <section className="landingIntro">
          <h1>Euthyna</h1>
          <p>An agent buys a lookup, and payment settles on Sepolia only for the deal it accepted.</p>
          <a className="verifyLink" href={process.env.NEXT_PUBLIC_BASE_PATH + '/auditor/'}>
            Verify the two Sepolia settlements
          </a>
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
          <p><a href={repository + '#run-locally'}>Run the orders locally with the README.</a></p>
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
