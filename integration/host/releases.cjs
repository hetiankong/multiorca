'use strict'
const projects = {
  Orca: 'stablyai/orca',
  Multica: 'multica-ai/multica'
}

// These checks are user initiated. Never download code or pass a URL from the response to the OS.
async function compare(pins, request = fetch) {
  return Promise.all(
    Object.entries(projects).map(async ([name, repo]) => {
      const installed = pins[name.toLowerCase()].tag
      try {
        const response = await request(
          'https://api.github.com/repos/' + repo + '/releases/latest',
          {
            signal: AbortSignal.timeout(9000),
            redirect: 'error',
            credentials: 'omit',
            headers: { 'User-Agent': 'MultiOrca', Accept: 'application/vnd.github+json' }
          }
        )
        if (!response.ok) throw new Error('Could not check ' + name)
        const latest = await response.json()
        if (!/^v\d+\.\d+\.\d+$/.test(latest.tag_name) || latest.draft || latest.prerelease)
          throw new Error('Unexpected release')
        return { name, installed, latest: latest.tag_name }
      } catch {
        return { name, installed, latest: null }
      }
    })
  )
}
module.exports = { compare }
