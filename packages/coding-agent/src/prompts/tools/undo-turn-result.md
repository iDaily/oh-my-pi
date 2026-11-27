Recalled {{turns}} user turn(s).
{{#if restored}}Restored: {{#each restored}}{{path}} (+{{added}}/-{{removed}}) {{/each}}{{/if}}
{{#if failed}}Failed: {{#each failed}}{{path}} {{/each}}{{/if}}
{{#if warnings}}Irreversible: {{#each warnings}}{{tool}} {{/each}}{{/if}}
{{#if editorText}}Composer restored.{{/if}}
