select tenant_id, report_month, card_id, successful_txn_count,
       successful_txn_count >= 1 as is_active
from {{ source('synthetic', 'card_totals') }}
