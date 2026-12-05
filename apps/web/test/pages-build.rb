require 'yaml'

workflow = YAML.safe_load(File.read(File.expand_path('../../../.github/workflows/pages.yml', __dir__)))
steps = workflow.fetch('jobs').fetch('build').fetch('steps')
unit = steps.index do |step|
  step['run'] == 'pnpm test:unit' && step['working-directory'] == 'apps/web' &&
    !step.key?('if') && !step.fetch('continue-on-error', false)
end
upload = steps.index { |step| step.fetch('uses', '').start_with?('actions/upload-pages-artifact@') }
abort 'build must run pnpm test:unit in apps/web' unless unit
abort 'build must run pnpm test:unit before artifact upload' unless upload && unit < upload
jobs = workflow.fetch('jobs')
guard = jobs['check-pages-build']
abort 'deploy must require the page build check' unless
  guard && guard['uses'] == './.github/workflows/check-pages-build.yml' &&
  !guard.key?('if') && Array(jobs.fetch('deploy')['needs']).include?('check-pages-build')
puts '1 workflow check passed'
