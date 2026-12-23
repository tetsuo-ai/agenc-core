import { z } from 'zod/v4'
import { normalizedUrlText } from './urlText.js'

/** A URL field whose value is the URL's normalized text. */
export function urlSchema() {
  return z.string().overwrite(normalizedUrlText).url()
}
