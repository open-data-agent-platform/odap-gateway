select tenant_id, report_month, card_id, is_success
from {{ source('synthetic', 'card_issues') }}
