export default {
  framework: {
    name: "@storybook/react-vite",
    options: { builder: { viteConfigPath: null } },
  },
  stories: ["../ui/**/*.stories.jsx"],
  staticDirs: ["../public"],
};
