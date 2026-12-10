export const meta = { title: 'Cart', viewport: 'mobile' }

const items = [
  { name: 'Linen shirt', price: 39 },
  { name: 'Canvas tote', price: 15 },
]

export default function Cart() {
  return (
    <main style={{ padding: 24, fontFamily: 'system-ui, sans-serif', color: '#111827' }}>
      <h1 style={{ fontSize: 24, margin: '0 0 16px' }}>Your cart</h1>
      <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
        {items.map((it) => (
          <li key={it.name} style={{ display: 'flex', justifyContent: 'space-between', padding: '12px 0', borderBottom: '1px solid #e5e7eb' }}>
            <span>{it.name}</span>
            <span>${it.price}.00</span>
          </li>
        ))}
      </ul>
      <p style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 600 }}>
        <span>Total</span>
        <span>$54.00</span>
      </p>
      <button data-testid="cart-primary" style={{ width: '100%', padding: 14, border: 0, borderRadius: 10, background: '#2563eb', color: '#ffffff', fontSize: 16, fontWeight: 600 }}>
        Checkout
      </button>
      <button data-testid="cart-secondary" style={{ width: '100%', marginTop: 8, padding: 14, borderRadius: 10, border: '1px solid #d1d5db', background: '#ffffff', color: '#111827', fontSize: 16 }}>
        Continue shopping
      </button>
    </main>
  )
}
