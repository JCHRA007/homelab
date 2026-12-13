import { createClient } from '@supabase/supabase-js'

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY

if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error(
    'Mangler VITE_SUPABASE_URL eller VITE_SUPABASE_ANON_KEY. Sett disse i Netlify sine Environment variables.'
  )
}

// Klient med innlogging (Hytta strøm). Når noen er logget inn, sendes brukerens token i stedet for anon-nøkkelen.
export const supabase = createClient(supabaseUrl, supabaseAnonKey)

// Alltid rollen anon, uavhengig av innlogging. De offentlige statuskortene (device_status/device_metrics)
// har bare leserett for anon, så de ville blitt tomme for en innlogget bruker.
export const supabasePublic = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false,
    storageKey: 'sb-homelab-public',
  },
})
