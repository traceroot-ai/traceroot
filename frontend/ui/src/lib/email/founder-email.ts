// The founder-signed product email format lives in @traceroot/core/email/founder, so
// the worker's First look email is rendered by the same code as the welcome.
export {
  renderFounderEmail,
  FOUNDER_SIGNOFF,
  PRODUCT_OPT_OUT_LABEL,
  type FounderEmailCopy,
} from "@traceroot/core/email/founder";
