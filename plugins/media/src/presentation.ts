import type { EntryPresentation, PluginPresentation } from '@rho-workspace/plugin-contracts';

export const presentation: PluginPresentation = {
  categoryOrder: 20,
  order: 20,
  description: "Media previews images, PDFs and Office files. Image and PDF regions refer to the original version and its declared dimensions.",
  icon: {"background": "#F3E9F2", "color": "#8A4A7C", "paths": ["M5.5 4.5h13a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2z", "m4 18 5-5 4 4 3-3 4 4"]},
  dependencies: [{"pluginId": "files", "purpose": "to read registered media files"}],
  developer: "Rho",
  license: "AGPL-3.0-only",
  links: [{"label": "Source", "url": "https://github.com/YuLab-SMU/Rho-plugins/tree/main/plugins/media"}, {"label": "Privacy", "url": "https://github.com/YuLab-SMU/Rho-plugins/blob/main/PRIVACY.md"}],
  displayName: 'Media',
  tagline: 'Images, PDFs and Office previews',
  category: 'Figures & media',
  examplePrompts: [
    '“How many pages does report.pdf have, and what size are they?”',
    '“Check that the box I drew is inside page 3 of report.pdf.”',
    '“Describe figures/umap.png: format and dimensions.”',
  ],
  readOnly: true, runsCode: false,
};
export const operationPresentation = {
  'media.describe': { order: 10, displayName: 'Describe media and check image or PDF regions', description: "Reads declared metadata and validates regions on images and PDF pages.", readOnly: true, runsCode: false },
} satisfies Record<string, EntryPresentation>;
export const viewPresentation: EntryPresentation = { description: "Previews an image, PDF or Office file from its original source version.", displayName: 'Media', readOnly: true, runsCode: false };

export const skillPresentation: EntryPresentation = {"displayName": "Media workspace", "description": "Teaches your Agent to inspect original media metadata and validate coordinate regions."};
