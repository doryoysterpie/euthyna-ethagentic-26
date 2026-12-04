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
puts '1 workflow check passed'
