import type { Metadata } from 'next'
import limits from '../content/claim-limits.md'
import settlements from '../public/evidence/settlements.json'

const repository = 'https://github.com/doryoysterpie/euthyna-ethagentic-26'
const explorer = 'https://sepolia.etherscan.io/tx/'
const title = 'A settlement layer for agents that pay for things.'
export const metadata: Metadata = { title, description: title }

export default function Home() {
  const [heading, ...body] = limits.trim().split('\n')
  return (
    <>
      <main className="landing">
        <section className="landingIntro">
          <h1>{title}</h1>
          <p>A business sets its agent's limits. Sellers see only the customer data they need. A contract on Ethereum pays only when every signed record agrees, and anyone can check the payment afterwards.</p>
          <a className="verifyLink" href={process.env.NEXT_PUBLIC_BASE_PATH + '/auditor/'}>
            Verify the two Sepolia settlements
          </a>
        </section>
        <section className="card">
          <h2>Where it fits</h2>
          <p>In this demo the business is a bank, but the roles are keys, not institutions. An exchange, a fintech or a payments company whose agent buys from outside providers fits the same way. It runs on Sepolia with test keys and test tokens.</p>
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
