# Vendored browser libraries

Served as static files at `/static/vendor/…`. Kept here rather than as npm dependencies because the npm packages pull
in Algolia's hosted-search client libraries (about 25 MB) that Hermeneut never uses.

| File | Package | Version | License |
| --- | --- | --- | --- |
| `autocomplete-js.min.js` | `@algolia/autocomplete-js` (`dist/umd/index.production.js`) | 1.19.14 | MIT |
| `autocomplete-theme-classic.min.css` | `@algolia/autocomplete-theme-classic` (`dist/theme.min.css`) | 1.19.14 | MIT |

Both keep their license header. To update, `npm pack` the same version of each package, copy the files above over these,
bump the versions here and in this table, and run `npm test` and a look at the quick-search box in light and dark
themes. The page's Content-Security-Policy (`connect-src 'self'`) stops the library from reaching any other host.
