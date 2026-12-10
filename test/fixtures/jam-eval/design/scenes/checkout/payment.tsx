export const meta = { title: 'Payment', viewport: 'mobile' }

export default function Payment() {
  return (
    <main style={{ padding: 24, fontFamily: 'system-ui, sans-serif', color: '#111827' }}>
      <h1 style={{ fontSize: 24, margin: '0 0 16px' }}>Payment</h1>
      <label style={{ display: 'block', marginBottom: 12 }}>
        Card number
        <input placeholder="1234 5678 9012 3456" style={{ display: 'block', width: '100%', padding: 12, marginTop: 4, border: '1px solid #d1d5db', borderRadius: 8 }} />
      </label>
      <button data-testid="pay" style={{ width: '100%', padding: 14, border: 0, borderRadius: 10, background: '#2563eb', color: '#ffffff', fontSize: 16, fontWeight: 600 }}>
        Pay $54.00
      </button>
    </main>
  )
}
