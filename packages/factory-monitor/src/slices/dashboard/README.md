# Dashboard Slice

Pure, zero-I/O, single-file HTML dashboard renderer for `factory-monitor`.

- Consumes canonical `factory-monitor` snapshots and `@melodic-software/factory-core` KPI rollups.
- Renders all 7 active `factory-*` lifecycle stages in order (`intake`, `dossier`, `work`, `pr-pipeline`, `unblock`, `merge`, `sweep`) derived from `DEFAULT_FACTORY_CONFIG.lanes`.
- Produces dark/light responsive CSS and inline SVG sparklines/bars with zero CDN links, zero scripts, and strict HTML escaping.
