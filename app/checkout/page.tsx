'use client'
import { useState, useEffect, useRef } from 'react'
import { useRouter } from 'next/navigation'
import { loadStripe } from '@stripe/stripe-js'
import { getPricePerPrintCents, formatCents, SHIPPING_FLAT_CENTS } from '@/lib/pricing'

const stripePromise = loadStripe(process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY!)

type CartItem = { size: string; quantity: number; stamp: any; fileName: string; photoPath: string }
type Finish = 'lustre' | 'gloss'

// Per-print price in dollars, from the single source of truth in lib/pricing —
// the same module /api/checkout charges from, so what the customer sees here is
// exactly what Stripe bills.
// Everything below stays in whole cents until the moment it is printed.

const inputStyle: React.CSSProperties = {
  width: '100%', padding: '10px 14px', fontSize: 14,
  border: '1px solid rgba(43,42,40,0.15)', borderRadius: 10,
  background: '#F7F3EE', color: '#2B2A28', fontFamily: 'inherit', outline: 'none',
}
const labelStyle: React.CSSProperties = {
  fontSize: 11, fontWeight: 500, letterSpacing: '0.08em',
  textTransform: 'uppercase', color: '#8A6F5A', display: 'block', marginBottom: 4,
}

export default function CheckoutPage() {
  const router = useRouter()
  const [cart, setCart] = useState<CartItem[]>([])
  const [step, setStep] = useState<'shipping' | 'quoting' | 'payment' | 'preparing' | 'processing'>('shipping')
  const [error, setError] = useState('')
  const [orderId, setOrderId] = useState('')
  const [stripeReady, setStripeReady] = useState(false)
  const paymentRef = useRef<HTMLDivElement>(null)
  const paymentElRef = useRef<{ unmount: () => void } | null>(null)
  const stripeStateRef = useRef<{ stripe: any; elements: any } | null>(null)
  const clientSecretRef = useRef<string | null>(null)
  const [shippingCents, setShippingCents] = useState<number | null>(null)
  // Promotional code. The browser only ever carries the typed string and what
  // the server said it was worth — never a discount it worked out for itself.
  const [promoCode, setPromoCode] = useState('')
  const [promoError, setPromoError] = useState('')
  const [promoFreedCents, setPromoFreedCents] = useState(0)
  // Sales tax is worked out server-side from the shipping address, so it is
  // unknown until /api/checkout answers. null means "not known yet" and renders
  // nothing, which is honest; 0 means "known, and none is owed".
  const [taxCents, setTaxCents] = useState<number | null>(null)
  // FIX: finish required, no default — customer must choose
  const [finish, setFinish] = useState<Finish | null>(null)
  const [shipping, setShipping] = useState({
    name: '', email: '', line1: '', line2: '', city: '', state: '', zip: '', country: 'US'
  })

  useEffect(() => {
    // FIX (Cart persistence): read from localStorage with TTL
    let mounted = true
    import('@/lib/storage').then(({getWithTTL, clearStored}) => {
      if (!mounted) return
      const parsed = getWithTTL<any[]>('print-cart')
      if (!parsed) { router.push('/'); return }
      if (!Array.isArray(parsed) || parsed.some((i:any) => !i.photoPath)) {
        clearStored('print-cart')
        router.push('/studio')
        return
      }
      setCart(parsed)
      const storedFinish = getWithTTL<string>('print-finish')
      if (storedFinish === 'lustre' || storedFinish === 'gloss') {
        setFinish(storedFinish)
      }
    })
    return () => { mounted = false }
  }, [])

  const totalQty = cart.reduce((s, i) => s + i.quantity, 0)
  const lineCents = (item: { size: string; quantity: number }) =>
    getPricePerPrintCents(item.size, totalQty) * item.quantity
  const subtotalCents = cart.reduce((s, i) => s + lineCents(i), 0)

  // One row per size, not one per photo. Each photo is its own cart item, so a
  // twenty-print order rendered as twenty rows all reading "1x 4x6" print" —
  // indistinguishable from each other and pushing the total far below the fold
  // on a phone. Grouping collapses rows that differ by filter or stamp, which is
  // fine here: this panel is for checking the money, and the studio still shows
  // the per-photo detail. Price per size is uniform at any one cart quantity, so
  // a grouped row is never a mix of prices.
  const summaryRows = Array.from(
    cart.reduce((acc, item) => {
      const row = acc.get(item.size) ?? { size: item.size, quantity: 0, cents: 0 }
      row.quantity += item.quantity
      row.cents += lineCents(item)
      acc.set(item.size, row)
      return acc
    }, new Map<string, { size: string; quantity: number; cents: number }>()).values()
  ).sort((a, b) => b.cents - a.cents)

  // The studio warns about a missing date, and then the customer walks to a
  // page that groups prints by size and never mentions it again - so the last
  // word on a blank corner came before they decided to pay for it. One muted
  // row, matching the Finish line, and a way back. Kept in step with the
  // studio's own test: an override wins over the camera's date, and a stamp
  // switched off entirely is not a missing date, it is a plain print.
  // Counted in photos, not prints, to match the number the studio just showed
  // them. Two prints of one dateless photo is one problem, and a count that
  // climbed from 3 to 4 between screens would read as a bug.
  const datelessPhotos = new Set(
    cart.filter(item => {
      const st = item.stamp ?? {}
      return st.style !== 'none' && !(st.showDate && (st.capturedAtOverride ?? st.capturedAt))
    }).map(item => item.photoPath)
  ).size
  // Must match what /api/checkout charged, or the Pay button lies about the
  // amount. The API sums in cents, so this does too.
  const totalCents =
    shippingCents !== null
      ? Math.max(0, subtotalCents - promoFreedCents) + shippingCents + (taxCents ?? 0)
      : subtotalCents

  const handleShippingSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError('')

    if (!finish) {
      setError('Please choose a print finish (lustre or gloss)')
      return
    }

    setStep('quoting')

    let liveShippingCents: number
    try {
      const quoteRes = await fetch('/api/shipping-quote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: cart.map(i => ({ size: i.size, quantity: i.quantity })),
          destinationCountryCode: shipping.country,
          finish,
        }),
      })
      if (!quoteRes.ok) {
        const err = await quoteRes.json().catch(() => ({}))
        throw new Error(err.error || 'Could not calculate shipping')
      }
      const quoteData = await quoteRes.json()
      liveShippingCents = quoteData.shippingCents
      setShippingCents(liveShippingCents)
    } catch (err: any) {
      setError(err.message ?? 'Could not calculate shipping')
      setStep('shipping')
      return
    }

    setStep('preparing')
    try {
      const res = await fetch('/api/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: shipping.email,
          items: cart.map(item => ({
            size: item.size,
            quantity: item.quantity,
            stamp: item.stamp,
            photoPath: item.photoPath,
          })),
          shippingAddress: {
            name: shipping.name, line1: shipping.line1, line2: shipping.line2,
            city: shipping.city, state: shipping.state, zip: shipping.zip, country: shipping.country,
          },
          shippingCents: liveShippingCents,
          finish,
          promoCode: promoCode.trim() || undefined,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        // A rejected code belongs beside the code box, not in the page-level
        // error banner — otherwise "That code has expired" reads as though the
        // whole order failed.
        if (data?.field === 'promoCode') {
          setPromoError(data.error || 'That code could not be applied.')
          setStep('shipping')
          return
        }
        throw new Error(data?.error || 'Something went wrong')
      }
      setPromoError('')
      setOrderId(data.orderId)
      if (typeof data.breakdown?.tax === 'number') {
        setTaxCents(data.breakdown.tax)
      }
      if (typeof data.breakdown?.shipping === 'number') {
        setShippingCents(data.breakdown.shipping)
      }
      if (typeof data.breakdown?.promoFreedCents === 'number') {
        setPromoFreedCents(data.breakdown.promoFreedCents)
      }

      // A wholly promotional order costs nothing, so there is nothing to pay
      // for. Stripe cannot take a zero-amount payment; the server has already
      // placed and fulfilled the order, so go straight to tracking it rather
      // than showing a payment form that would have nothing to collect.
      if (data.free) {
        const { clearStored } = await import('@/lib/storage')
        clearStored('print-cart')
        clearStored('print-finish')
        // Same destination and query flag the card path lands on, so the order
        // page shows "Confirming your order" rather than a bare pending state.
        router.push(`/orders/${data.orderId}?success=true`)
        return
      }

      clientSecretRef.current = data.clientSecret
      setStep('payment')
    } catch (err: any) {
      setError(err.message ?? 'Something went wrong')
      setStep('shipping')
    }
  }

  useEffect(() => {
    if (step !== 'payment') return
    if (!paymentRef.current) return
    if (stripeStateRef.current) return
    const cs = clientSecretRef.current
    if (!cs) return

    let cancelled = false
    ;(async () => {
      const stripe = await stripePromise
      if (!stripe || cancelled || !paymentRef.current) return
      const elements = stripe.elements({
        clientSecret: cs,
        appearance: {
          theme: 'stripe',
          variables: {
            colorPrimary: '#D97A43',
            colorBackground: '#F7F3EE',
            fontFamily: 'Inter, system-ui, sans-serif',
          },
        },
      })
      const paymentEl = elements.create('payment')
      paymentEl.mount(paymentRef.current)
      paymentEl.on('ready', () => { if (!cancelled) setStripeReady(true) })
      paymentElRef.current = paymentEl
      stripeStateRef.current = { stripe, elements }
    })()

    return () => { cancelled = true }
  }, [step])

  /**
   * Return to the shipping step from payment.
   *
   * There was no way back at all: the only control on the payment step was Pay,
   * and the address was not even displayed, so a wrong ZIP was both invisible
   * and uncorrectable. That matters more than a normal back button, because the
   * address decides both where the parcel goes and how much sales tax is owed.
   *
   * Everything Stripe-related has to be torn down, not just hidden. The payment
   * form is bound to a PaymentIntent created for the previous address, with that
   * address's tax baked into the amount. Leaving it mounted would let someone
   * edit their address and then pay a total calculated for the old one. Clearing
   * these makes the mount effect build a fresh form against the new intent.
   */
  const editShipping = () => {
    if (step === 'processing') return
    try { paymentElRef.current?.unmount() } catch { /* already gone */ }
    paymentElRef.current = null
    stripeStateRef.current = null
    clientSecretRef.current = null
    setStripeReady(false)
    setTaxCents(null)
    setError('')
    setStep('shipping')
  }

  const handlePaymentSubmit = async () => {
    if (!stripeReady || !stripeStateRef.current) return
    setStep('processing')
    try {
      const { stripe, elements } = stripeStateRef.current
      // FIX (Cart persistence): clear cart before redirecting to Stripe.
      // Order is already saved in Supabase; if payment fails the user can
      // recover via the order ID in the URL.
      const {clearStored} = await import('@/lib/storage')
      clearStored('print-cart')
      clearStored('print-finish')
      const { error: stripeError } = await stripe.confirmPayment({
        elements,
        confirmParams: {
          return_url: `${window.location.origin}/orders/${orderId}?success=true`,
        },
      })
      if (stripeError) {
        setError(stripeError.message ?? 'Payment failed')
        setStep('payment')
      }
    } catch (err: any) {
      setError(err.message ?? 'Payment failed')
      setStep('payment')
    }
  }

  const isShippingStep = step === 'shipping' || step === 'quoting' || step === 'preparing'
  const submitButtonLabel =
    step === 'quoting' ? 'Calculating shipping…' :
    step === 'preparing' ? 'Preparing…' :
    'Continue to payment →'

  return (
    <div style={{ maxWidth: 900, margin: '0 auto', padding: '48px 24px' }}>
      {/* There was no way back from here, and no sign that leaving would cost
          you the order you had just spent ten minutes building. The studio now
          restores itself, so this is a real return rather than a fresh start. */}
      <button
        onClick={() => router.push('/studio')}
        style={{
          background: 'none', border: 'none', padding: 0, marginBottom: 14,
          color: '#8A6F5A', fontSize: 13, cursor: 'pointer',
          fontFamily: 'inherit', display: 'inline-flex', alignItems: 'center', gap: 6,
        }}
      >
        ← Back to your photos
      </button>
      <h1 style={{ fontFamily: "'Cormorant Garamond', Georgia, serif", fontSize: 40, fontWeight: 400, marginBottom: 8, color: '#2B2A28' }}>Checkout</h1>
      <p style={{ fontSize: 13, color: '#8A6F5A', marginBottom: 40, letterSpacing: '0.04em' }}>
        Complete your order below. Your order is saved — you can go back and change it.
      </p>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 320px', gap: 32 }} className="checkout-grid">
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 32 }}>
            {['Shipping', 'Payment'].map((s, i) => {
              const active = (i === 0 && isShippingStep) || (i === 1 && (step === 'payment' || step === 'processing'))
              const done = i === 0 && (step === 'payment' || step === 'processing')
              // The completed Shipping chip looked clickable and wasn't — it was
              // plain markup. Now it does what it appears to do.
              const goBack = i === 0 && done && step !== 'processing'
              return (
                <div key={s} onClick={goBack ? editShipping : undefined}
                  role={goBack ? 'button' : undefined}
                  style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: goBack ? 'pointer' : 'default' }}>
                  <div style={{ width: 24, height: 24, borderRadius: '50%', background: done ? '#D97A43' : active ? '#2B2A28' : 'rgba(43,42,40,0.1)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, fontWeight: 600, color: active || done ? '#F7F3EE' : '#8A6F5A' }}>
                    {done ? '✓' : i + 1}
                  </div>
                  <span style={{ fontSize: 12, fontWeight: 500, color: active ? '#2B2A28' : '#8A6F5A', letterSpacing: '0.06em', textTransform: 'uppercase' }}>{s}</span>
                  {i === 0 && <div style={{ width: 32, height: 1, background: 'rgba(43,42,40,0.1)' }} />}
                </div>
              )
            })}
          </div>

          {error && (
            <div style={{ marginBottom: 16, padding: '12px 16px', background: '#FDE8E8', border: '1px solid #F5C6C6', borderRadius: 10, color: '#C0392B', fontSize: 13 }}>
              {error}
            </div>
          )}

          {isShippingStep && (
            <form onSubmit={handleShippingSubmit}>
              {/* FIX (Finish): if finish was set in studio, show as confirmed;
                  otherwise show the picker (backward-compat for direct nav). */}
              <div style={{ marginBottom: 32, padding: 20, background: '#EFE8DF', borderRadius: 14, border: '1px solid rgba(43,42,40,0.06)' }}>
                {finish ? (
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div>
                      <p style={{ ...labelStyle, marginBottom: 4 }}>Print finish</p>
                      <p style={{ fontSize: 14, color: '#2B2A28', textTransform: 'capitalize', margin: 0, fontWeight: 500 }}>{finish}</p>
                    </div>
                    <button
                      type="button"
                      onClick={async () => {
                        const {clearStored} = await import('@/lib/storage')
                        clearStored('print-finish')
                        setFinish(null)
                      }}
                      style={{ background: 'none', border: 'none', color: '#D97A43', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit', textDecoration: 'underline' }}
                    >Change</button>
                  </div>
                ) : (
                  <>
                    <p style={{ ...labelStyle, marginBottom: 8 }}>Print finish <span style={{ color: '#D97A43' }}>*</span></p>
                    <p style={{ fontSize: 12, color: '#8A6F5A', marginBottom: 14, lineHeight: 1.5 }}>
                      Choose how your prints feel and look. Both are professional photo paper — this changes the surface only.
                    </p>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }} className="form-grid">
                      <button
                        type="button"
                        onClick={() => setFinish('lustre')}
                        style={{
                          padding: '14px 16px',
                          background: '#F7F3EE',
                          color: '#2B2A28',
                          border: '1px solid rgba(43,42,40,0.15)',
                          borderRadius: 10,
                          fontFamily: 'inherit',
                          textAlign: 'left',
                          cursor: 'pointer',
                        }}
                      >
                        <div style={{ fontSize: 14, fontWeight: 500, marginBottom: 4 }}>Lustre</div>
                        <div style={{ fontSize: 11, opacity: 0.7, lineHeight: 1.4 }}>Semi-matte. Soft sheen, resists fingerprints. Best for portraits and family photos.</div>
                      </button>
                      <button
                        type="button"
                        onClick={() => setFinish('gloss')}
                        style={{
                          padding: '14px 16px',
                          background: '#F7F3EE',
                          color: '#2B2A28',
                          border: '1px solid rgba(43,42,40,0.15)',
                          borderRadius: 10,
                          fontFamily: 'inherit',
                          textAlign: 'left',
                          cursor: 'pointer',
                        }}
                      >
                        <div style={{ fontSize: 14, fontWeight: 500, marginBottom: 4 }}>Gloss</div>
                        <div style={{ fontSize: 11, opacity: 0.7, lineHeight: 1.4 }}>Shiny finish. Vivid colors, high contrast. Classic photo lab look.</div>
                      </button>
                    </div>
                  </>
                )}
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }} className="form-grid">
                <div style={{ gridColumn: '1/-1' }}>
                  <label style={labelStyle}>Full name</label>
                  <input required style={inputStyle} value={shipping.name} onChange={e => setShipping(s => ({ ...s, name: e.target.value }))} />
                </div>
                <div style={{ gridColumn: '1/-1' }}>
                  <label style={labelStyle}>Email</label>
                  <input required type="email" style={inputStyle} value={shipping.email} onChange={e => setShipping(s => ({ ...s, email: e.target.value }))} />
                </div>
                <div style={{ gridColumn: '1/-1' }}>
                  <label style={labelStyle}>Street address</label>
                  <input required style={inputStyle} value={shipping.line1} onChange={e => setShipping(s => ({ ...s, line1: e.target.value }))} />
                </div>
                <div style={{ gridColumn: '1/-1' }}>
                  <input style={inputStyle} placeholder="Apt, suite (optional)" value={shipping.line2} onChange={e => setShipping(s => ({ ...s, line2: e.target.value }))} />
                </div>
                <div>
                  <label style={labelStyle}>City</label>
                  <input required style={inputStyle} value={shipping.city} onChange={e => setShipping(s => ({ ...s, city: e.target.value }))} />
                </div>
                <div>
                  <label style={labelStyle}>State</label>
                  <input required style={inputStyle} placeholder="FL" value={shipping.state} onChange={e => setShipping(s => ({ ...s, state: e.target.value }))} />
                </div>
                <div>
                  <label style={labelStyle}>ZIP code</label>
                  <input required style={inputStyle} value={shipping.zip} onChange={e => setShipping(s => ({ ...s, zip: e.target.value }))} />
                </div>
                <div>
                  <label style={labelStyle}>Country</label>
                  <select style={inputStyle} value={shipping.country} onChange={e => setShipping(s => ({ ...s, country: e.target.value }))}>
                    <option value="US">United States</option>
                  </select>
                </div>
                {/* Promotion code. Optional, and deliberately quiet: a prominent
                    empty discount box makes every customer without one feel they
                    are paying too much, and sends them off to hunt for a code
                    instead of finishing the order. */}
                <div style={{ gridColumn: '1/-1' }}>
                  <label style={labelStyle}>Promo code <span style={{ textTransform: 'none', letterSpacing: 0, fontStyle: 'italic' }}>(optional)</span></label>
                  <input
                    style={{ ...inputStyle, textTransform: 'uppercase', ...(promoError ? { borderColor: '#C0392B' } : {}) }}
                    value={promoCode}
                    autoCapitalize="characters"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={e => { setPromoCode(e.target.value); if (promoError) setPromoError('') }}
                  />
                  {promoError && (
                    <p style={{ fontSize: 12, color: '#C0392B', margin: '6px 0 0' }}>{promoError}</p>
                  )}
                </div>
              </div>
              <button
                type="submit"
                disabled={step === 'quoting' || step === 'preparing' || !finish}
                style={{
                  width: '100%',
                  marginTop: 24,
                  padding: 14,
                  background: '#2B2A28',
                  color: '#F7F3EE',
                  border: 'none',
                  borderRadius: 12,
                  fontSize: 13,
                  fontWeight: 500,
                  letterSpacing: '0.06em',
                  textTransform: 'uppercase',
                  cursor: (!finish || step === 'quoting' || step === 'preparing') ? 'not-allowed' : 'pointer',
                  fontFamily: 'inherit',
                  opacity: (step === 'quoting' || step === 'preparing' || !finish) ? 0.5 : 1,
                }}
              >
                {!finish ? 'Choose a finish to continue' : submitButtonLabel}
              </button>
            </form>
          )}

          {(step === 'payment' || step === 'processing') && (
            <div>
              {/* Show what was entered. Until now the payment step displayed no
                  address at all, so a typo could not be spotted before paying. */}
              <div style={{ marginBottom: 20, padding: '14px 16px', background: '#EFE8DF', border: '1px solid rgba(43,42,40,0.1)', borderRadius: 12 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, marginBottom: 6 }}>
                  <span style={{ fontFamily: 'Courier New, monospace', fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', color: '#8A6F5A' }}>Shipping to</span>
                  {step !== 'processing' && (
                    <button onClick={editShipping} style={{ background: 'none', border: 'none', padding: 0, color: '#D97A43', fontSize: 12, fontFamily: 'inherit', textDecoration: 'underline', cursor: 'pointer' }}>
                      Edit
                    </button>
                  )}
                </div>
                <p style={{ fontSize: 13, color: '#2B2A28', lineHeight: 1.5 }}>
                  {shipping.name}<br />
                  {shipping.line1}{shipping.line2 ? `, ${shipping.line2}` : ''}<br />
                  {shipping.city}, {shipping.state} {shipping.zip}<br />
                  <span style={{ color: '#8A6F5A' }}>{shipping.email}</span>
                </p>
              </div>
              {!stripeReady && (
                <div style={{ textAlign: 'center', padding: '32px 0', color: '#8A6F5A', fontSize: 13 }}>
                  Loading payment form...
                </div>
              )}
              <div ref={paymentRef} style={{ minHeight: stripeReady ? 'auto' : 0 }} />
              {stripeReady && (
                <button
                  onClick={handlePaymentSubmit}
                  disabled={step === 'processing'}
                  style={{ width: '100%', marginTop: 20, padding: 14, background: '#D97A43', color: '#F7F3EE', border: 'none', borderRadius: 12, fontSize: 13, fontWeight: 500, letterSpacing: '0.06em', textTransform: 'uppercase', cursor: step === 'processing' ? 'not-allowed' : 'pointer', fontFamily: 'inherit', opacity: step === 'processing' ? 0.6 : 1 }}>
                  {step === 'processing' ? 'Processing...' : `Pay ${formatCents(totalCents)}`}
                </button>
              )}
            </div>
          )}
        </div>

        <div style={{ background: '#EFE8DF', borderRadius: 20, border: '1px solid rgba(43,42,40,0.08)', padding: 24, height: 'fit-content' }}>
          <h2 style={{ fontFamily: "'Cormorant Garamond', Georgia, serif", fontSize: 20, fontWeight: 400, marginBottom: 16 }}>Order summary</h2>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 16 }}>
            {summaryRows.map(row => (
              <div key={row.size} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13 }}>
                <span style={{ color: '#8A6F5A' }}>{row.quantity}× {row.size}" print</span>
                <span style={{ fontWeight: 500 }}>{formatCents(row.cents)}</span>
              </div>
            ))}
          </div>
          {finish && (
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: '#8A6F5A', marginBottom: 12, paddingBottom: 12, borderBottom: '1px solid rgba(43,42,40,0.1)' }}>
              <span>Finish</span>
              <span style={{ textTransform: 'capitalize' }}>{finish}</span>
            </div>
          )}
          {datelessPhotos > 0 && (
            <div
              /* One wrapping sentence rather than a justified row: the summary
                 column is narrow, and space-between dropped the second link
                 onto a line of its own, left-aligned and looking stranded. */
              style={{ fontSize: 11, background: '#FAEEDA', border: '1px solid rgba(217,122,67,0.35)', borderRadius: 8, padding: '8px 10px', marginBottom: 12, color: '#8A5A12', lineHeight: 1.6 }}>
              &#9888; {datelessPhotos} photo{datelessPhotos > 1 ? 's' : ''} without a date.{' '}
              {/* New tab on purpose: this is a half-filled checkout form, and
                  navigating away from it to read an explanation would be a
                  cruel way to lose an address. */}
              <a href="/faq#no-date" target="_blank" rel="noopener noreferrer"
                style={{ color: '#D97A43', textDecoration: 'underline', whiteSpace: 'nowrap' }}>Why does this happen?</a>
              {' · '}
              <a href="/studio" style={{ color: '#D97A43', textDecoration: 'underline', whiteSpace: 'nowrap' }}>Review your order</a>
            </div>
          )}
          <div style={{ borderTop: finish ? 'none' : '1px solid rgba(43,42,40,0.1)', paddingTop: finish ? 0 : 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, color: '#8A6F5A' }}>
              <span>Subtotal</span><span>{formatCents(subtotalCents)}</span>
            </div>
            {promoFreedCents > 0 && (
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, color: '#D97A43' }}>
                <span>{promoCode.trim().toUpperCase()} · free prints</span>
                <span>-{formatCents(promoFreedCents)}</span>
              </div>
            )}
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, color: '#8A6F5A' }}>
              <span>Shipping</span>
              <span>
                {shippingCents === null
                  ? <span style={{ fontStyle: 'italic', fontSize: 11 }}>Flat {formatCents(SHIPPING_FLAT_CENTS)}</span>
                  : formatCents(shippingCents)}
              </span>
            </div>
            {taxCents !== null && (
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, color: '#8A6F5A' }}>
                <span>Sales tax</span>
                <span>{formatCents(taxCents)}</span>
              </div>
            )}
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 15, fontWeight: 600, paddingTop: 8, borderTop: '1px solid rgba(43,42,40,0.1)', marginTop: 4 }}>
              <span>Total</span>
              <span>
                {shippingCents === null
                  ? `${formatCents(subtotalCents)}+`
                  : formatCents(totalCents)}
              </span>
            </div>
          </div>
          <p style={{ marginTop: 16, fontSize: 11, color: '#8A6F5A', textAlign: 'center', letterSpacing: '0.04em' }}>🔒 Secure checkout via Stripe</p>
          <p style={{ marginTop: 8, fontSize: 10, color: '#8A6F5A', textAlign: 'center', lineHeight: 1.6 }}>
            By placing your order you agree to our{' '}
            <a href="/terms" target="_blank" style={{ color: '#D97A43', textDecoration: 'none' }}>Terms</a>,{' '}
            <a href="/privacy" target="_blank" style={{ color: '#D97A43', textDecoration: 'none' }}>Privacy Policy</a>, and{' '}
            <a href="/refund-shipping" target="_blank" style={{ color: '#D97A43', textDecoration: 'none' }}>Shipping & Refund Policy</a>.
          </p>
        </div>
      </div>
    </div>
  )
}
