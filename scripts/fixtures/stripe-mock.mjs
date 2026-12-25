// Ersätter npm:stripe i check-app-api-e2e.mjs, så att köpflödet kan köras
// utan Stripe-konto. Kassan "ligger" på checkout.stripe.test, som testets
// webbläsare svarar för.
export default class Stripe {
  checkout = {
    sessions: {
      create: (params) => {
        const line = params.line_items[0].price_data.product_data.name
        if (line.startsWith('STRIPEFEL')) return Promise.reject(new Error('påhittat Stripe-fel'))
        const url = new URL('https://checkout.stripe.test/pay')
        url.searchParams.set('order', params.client_reference_id)
        url.searchParams.set('success', params.success_url)
        // Allt som skickades till Stripe, så att testen kan jämföra versioner.
        url.searchParams.set('params', JSON.stringify(params))
        return Promise.resolve({ id: `cs_test_${params.client_reference_id}`, url: url.href, expires_at: params.expires_at })
      },
    },
  }
  webhooks = { constructEventAsync: (body) => Promise.resolve(JSON.parse(body)), constructEvent: (body) => JSON.parse(body) }
  paymentIntents = { retrieve: () => Promise.resolve({ latest_charge: { payment_method_details: { type: 'card' } } }) }
}
