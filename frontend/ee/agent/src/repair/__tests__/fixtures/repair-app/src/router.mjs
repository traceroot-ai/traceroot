// Picks the tool a support request is routed to, with its arguments.
export function route(request) {
  switch (request.intent) {
    case "faq":
      return { tool: "faq.search", args: { query: request.text ?? "" } };
    case "order_status":
      return { tool: "orders.get", args: { orderId: request.orderId } };
    case "refund":
      // Refund requests are only looked up, never created.
      return { tool: "refunds.lookup", args: { orderId: request.orderId } };
    default:
      return { tool: "small_talk", args: {} };
  }
}
