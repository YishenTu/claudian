import type { ProviderIconSvg, ProviderSvgChild } from '../core/providers/types';

const MCP_ICON_PATHS = [
  'M15.688 2.343a2.588 2.588 0 00-3.61 0l-9.626 9.44a.863.863 0 01-1.203 0 .823.823 0 010-1.18l9.626-9.44a4.313 4.313 0 016.016 0 4.116 4.116 0 011.204 3.54 4.3 4.3 0 013.609 1.18l.05.05a4.115 4.115 0 010 5.9l-8.706 8.537a.274.274 0 000 .393l1.788 1.754a.823.823 0 010 1.18.863.863 0 01-1.203 0l-1.788-1.753a1.92 1.92 0 010-2.754l8.706-8.538a2.47 2.47 0 000-3.54l-.05-.049a2.588 2.588 0 00-3.607-.003l-7.172 7.034-.002.002-.098.097a.863.863 0 01-1.204 0 .823.823 0 010-1.18l7.273-7.133a2.47 2.47 0 00-.003-3.537z',
  'M14.485 4.703a.823.823 0 000-1.18.863.863 0 00-1.204 0l-7.119 6.982a4.115 4.115 0 000 5.9 4.314 4.314 0 006.016 0l7.12-6.982a.823.823 0 000-1.18.863.863 0 00-1.204 0l-7.119 6.982a2.588 2.588 0 01-3.61 0 2.47 2.47 0 010-3.54l7.12-6.982z',
];

export function appendMCPIcon(container: HTMLElement): void {
  container.empty();

  const svg = container.createSvg('svg');
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('fill-rule', 'evenodd');
  svg.setAttribute('height', '1em');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '1em');

  for (const pathData of MCP_ICON_PATHS) {
    const path = svg.createSvg('path');
    path.setAttribute('d', pathData);
  }

  container.appendChild(svg);
}

export const OPENAI_PROVIDER_ICON: ProviderIconSvg = {
  viewBox: '-1 -.1 949.1 959.8',
  path: 'm925.8 456.3c10.4 23.2 17 48 19.7 73.3 2.6 25.3 1.3 50.9-4.1 75.8-5.3 24.9-14.5 48.8-27.3 70.8-8.4 14.7-18.3 28.5-29.7 41.2-11.3 12.6-23.9 24-37.6 34-13.8 10-28.5 18.4-44.1 25.3-15.5 6.8-31.7 12-48.3 15.4-7.8 24.2-19.4 47.1-34.4 67.7-14.9 20.6-33 38.7-53.6 53.6-20.6 15-43.4 26.6-67.6 34.4-24.2 7.9-49.5 11.8-75 11.8-16.9.1-33.9-1.7-50.5-5.1-16.5-3.5-32.7-8.8-48.2-15.7s-30.2-15.5-43.9-25.5c-13.6-10-26.2-21.5-37.4-34.2-25 5.4-50.6 6.7-75.9 4.1-25.3-2.7-50.1-9.3-73.4-19.7-23.2-10.3-44.7-24.3-63.6-41.4s-35-37.1-47.7-59.1c-8.5-14.7-15.5-30.2-20.8-46.3s-8.8-32.7-10.6-49.6c-1.8-16.8-1.7-33.8.1-50.7 1.8-16.8 5.5-33.4 10.8-49.5-17-18.9-31-40.4-41.4-63.6-10.3-23.3-17-48-19.6-73.3-2.7-25.3-1.3-50.9 4-75.8s14.5-48.8 27.3-70.8c8.4-14.7 18.3-28.6 29.6-41.2s24-24 37.7-34 28.5-18.5 44-25.3c15.6-6.9 31.8-12 48.4-15.4 7.8-24.3 19.4-47.1 34.3-67.7 15-20.6 33.1-38.7 53.7-53.7 20.6-14.9 43.4-26.5 67.6-34.4 24.2-7.8 49.5-11.8 75-11.7 16.9-.1 33.9 1.6 50.5 5.1s32.8 8.7 48.3 15.6c15.5 7 30.2 15.5 43.9 25.5 13.7 10.1 26.3 21.5 37.5 34.2 24.9-5.3 50.5-6.6 75.8-4s50 9.3 73.3 19.6c23.2 10.4 44.7 24.3 63.6 41.4 18.9 17 35 36.9 47.7 59 8.5 14.6 15.5 30.1 20.8 46.3 5.3 16.1 8.9 32.7 10.6 49.6 1.8 16.9 1.8 33.9-.1 50.8-1.8 16.9-5.5 33.5-10.8 49.6 17.1 18.9 31 40.3 41.4 63.6zm-333.2 426.9c21.8-9 41.6-22.3 58.3-39s30-36.5 39-58.4c9-21.8 13.7-45.2 13.7-68.8v-223q-.1-.3-.2-.7-.1-.3-.3-.6-.2-.3-.5-.5-.3-.3-.6-.4l-80.7-46.6v269.4c0 2.7-.4 5.5-1.1 8.1-.7 2.7-1.7 5.2-3.1 7.6s-3 4.6-5 6.5a32.1 32.1 0 0 1-6.5 5l-191.1 110.3c-1.6 1-4.3 2.4-5.7 3.2 7.9 6.7 16.5 12.6 25.5 17.8 9.1 5.2 18.5 9.6 28.3 13.2 9.8 3.5 19.9 6.2 30.1 8 10.3 1.8 20.7 2.7 31.1 2.7 23.6 0 47-4.7 68.8-13.8zm-455.1-151.4c11.9 20.5 27.6 38.3 46.3 52.7 18.8 14.4 40.1 24.9 62.9 31s46.6 7.7 70 4.6 45.9-10.7 66.4-22.5l193.2-111.5.5-.5q.2-.2.3-.6.2-.3.3-.6v-94l-233.2 134.9c-2.4 1.4-4.9 2.4-7.5 3.2-2.7.7-5.4 1-8.2 1-2.7 0-5.4-.3-8.1-1-2.6-.8-5.2-1.8-7.6-3.2l-191.1-110.4c-1.7-1-4.2-2.5-5.6-3.4-1.8 10.3-2.7 20.7-2.7 31.1s1 20.8 2.8 31.1c1.8 10.2 4.6 20.3 8.1 30.1 3.6 9.8 8 19.2 13.2 28.2zm-50.2-417c-11.8 20.5-19.4 43.1-22.5 66.5s-1.5 47.1 4.6 70c6.1 22.8 16.6 44.1 31 62.9 14.4 18.7 32.3 34.4 52.7 46.2l193.1 111.6q.3.1.7.2h.7q.4 0 .7-.2.3-.1.6-.3l81-46.8-233.2-134.6c-2.3-1.4-4.5-3.1-6.5-5a32.1 32.1 0 0 1-5-6.5c-1.3-2.4-2.4-4.9-3.1-7.6-.7-2.6-1.1-5.3-1-8.1v-227.1c-9.8 3.6-19.3 8-28.3 13.2-9 5.3-17.5 11.3-25.5 18-7.9 6.7-15.3 14.1-22 22.1-6.7 7.9-12.6 16.5-17.8 25.5zm663.3 154.4c2.4 1.4 4.6 3 6.6 5 1.9 1.9 3.6 4.1 5 6.5 1.3 2.4 2.4 5 3.1 7.6.6 2.7 1 5.4.9 8.2v227.1c32.1-11.8 60.1-32.5 80.8-59.7 20.8-27.2 33.3-59.7 36.2-93.7s-3.9-68.2-19.7-98.5-39.9-55.5-69.5-72.5l-193.1-111.6q-.3-.1-.7-.2h-.7q-.3.1-.7.2-.3.1-.6.3l-80.6 46.6 233.2 134.7zm80.5-121h-.1v.1zm-.1-.1c5.8-33.6 1.9-68.2-11.3-99.7-13.1-31.5-35-58.6-63-78.2-28-19.5-61-30.7-95.1-32.2-34.2-1.4-68 6.9-97.6 23.9l-193.1 111.5q-.3.2-.5.5l-.4.6q-.1.3-.2.7-.1.3-.1.7v93.2l233.2-134.7c2.4-1.4 5-2.4 7.6-3.2 2.7-.7 5.4-1 8.1-1 2.8 0 5.5.3 8.2 1 2.6.8 5.1 1.8 7.5 3.2l191.1 110.4c1.7 1 4.2 2.4 5.6 3.3zm-505.3-103.2c0-2.7.4-5.4 1.1-8.1.7-2.6 1.7-5.2 3.1-7.6 1.4-2.3 3-4.5 5-6.5 1.9-1.9 4.1-3.6 6.5-4.9l191.1-110.3c1.8-1.1 4.3-2.5 5.7-3.2-26.2-21.9-58.2-35.9-92.1-40.2-33.9-4.4-68.3 1-99.2 15.5-31 14.5-57.2 37.6-75.5 66.4-18.3 28.9-28 62.3-28 96.5v223q.1.4.2.7.1.3.3.6.2.3.5.6.2.2.6.4l80.7 46.6zm43.8 294.7 103.9 60 103.9-60v-119.9l-103.8-60-103.9 60z',
};

export const CLAUDE_PROVIDER_ICON: ProviderIconSvg = {
  viewBox: '0 -.01 39.5 39.53',
  path: 'm7.75 26.27 7.77-4.36.13-.38-.13-.21h-.38l-1.3-.08-4.44-.12-3.85-.16-3.73-.2-.94-.2-.88-1.16.09-.58.79-.53 1.13.1 2.5.17 3.75.26 2.72.16 4.03.42h.64l.09-.26-.22-.16-.17-.16-3.88-2.63-4.2-2.78-2.2-1.6-1.19-.81-.6-.76-.26-1.66 1.08-1.19 1.45.1.37.1 1.47 1.13 3.14 2.43 4.1 3.02.6.5.24-.17.03-.12-.27-.45-2.23-4.03-2.38-4.1-1.06-1.7-.28-1.02c-.1-.42-.17-.77-.17-1.2l1.23-1.67.68-.22 1.64.22.69.6 1.02 2.33 1.65 3.67 2.56 4.99.75 1.48.4 1.37.15.42h.26v-.24l.21-2.81.39-3.45.38-4.44.13-1.25.62-1.5 1.23-.81.96.46.79 1.13-.11.73-.47 3.05-.92 4.78-.6 3.2h.35l.4-.4 1.62-2.15 2.72-3.4 1.2-1.35 1.4-1.49.9-.71h1.7l1.25 1.86-.56 1.92-1.75 2.22-1.45 1.88-2.08 2.8-1.3 2.24.12.18.31-.03 4.7-1 2.54-.46 3.03-.52 1.37.64.15.65-.54 1.33-3.24.8-3.8.76-5.66 1.34-.07.05.08.1 2.55.24 1.09.06h2.67l4.97.37 1.3.86.78 1.05-.13.8-2 1.02-2.7-.64-6.3-1.5-2.16-.54h-.3v.18l1.8 1.76 3.3 2.98 4.13 3.84.21.95-.53.75-.56-.08-3.63-2.73-1.4-1.23-3.17-2.67h-.21v.28l.73 1.07 3.86 5.8.2 1.78-.28.58-1 .35-1.1-.2-2.26-3.17-2.33-3.57-1.88-3.2-.23.13-1.11 11.95-.52.61-1.2.46-1-.76-.53-1.23.53-2.43.64-3.17.52-2.52.47-3.13.28-1.04-.02-.07-.23.03-2.36 3.24-3.59 4.85-2.84 3.04-.68.27-1.18-.61.11-1.09.66-.97 3.93-5 2.37-3.1 1.53-1.79-.01-.26h-.09l-10.44 6.78-1.86.24-.8-.75.1-1.23.38-.4 3.14-2.16z',
};

export const OPENCODE_PROVIDER_ICON: ProviderIconSvg = {
  kind: 'composite',
  viewBox: '0 0 300 300',
  children: [
    {
      tag: 'g',
      attributes: {
        class: 'claudian-provider-icon-variant claudian-provider-icon-variant--light',
        transform: 'translate(30 0)',
      },
      children: [
        { tag: 'path', attributes: { d: 'M180 240H60V120H180V240Z', fill: '#D2D2D2' } },
        { tag: 'path', attributes: { d: 'M180 60H60V240H180V60ZM240 300H0V0H240V300Z', fill: '#1F1F1F' } },
      ],
    },
    {
      tag: 'g',
      attributes: {
        class: 'claudian-provider-icon-variant claudian-provider-icon-variant--dark',
        transform: 'translate(30 0)',
      },
      children: [
        { tag: 'path', attributes: { d: 'M180 240H60V120H180V240Z', fill: '#4B4646' } },
        { tag: 'path', attributes: { d: 'M180 60H60V240H180V60ZM240 300H0V0H240V300Z', fill: '#F1ECEC' } },
      ],
    },
  ],
};

export const PI_PROVIDER_ICON: ProviderIconSvg = {
  kind: 'composite',
  viewBox: '106.61 106.61 586.79 586.79',
  children: [
    {
      tag: 'path',
      attributes: {
        d: 'M165.29 165.29H517.36V400H400V517.36H282.65V634.72H165.29ZM282.65 282.65V400H400V282.65Z',
        fill: 'currentColor',
        'fill-rule': 'evenodd',
      },
    },
    {
      tag: 'path',
      attributes: {
        d: 'M517.36 400H634.72V634.72H517.36Z',
        fill: 'currentColor',
      },
    },
  ],
};

export const GROK_PROVIDER_ICON: ProviderIconSvg = {
  viewBox: '1.85 2.4 19.2 19.2',
  path: 'M3.25 3h4.18l4.8 6.64L17.88 3h3.17l-7.36 8.65L20.44 21h-4.18l-5.16-7.14L5.02 21H1.85l7.79-9.16L3.25 3Zm3.03 1.7 10.85 14.6h1.28L7.56 4.7H6.28Z',
};

/** Google's full-colour Antigravity mark; its ids are made unique per rendered copy. */
export const ANTIGRAVITY_PROVIDER_ICON: ProviderIconSvg = {
  kind: 'composite',
  viewBox: '22 22.5 136 136',
  children: [
    { tag: 'path', attributes: { d: "M144.248 149.062C151.748 154.688 162.998 150.938 152.685 140.625C121.748 110.625 128.31 28.125 89.8727 28.125C51.4352 28.125 57.9977 110.625 27.0602 140.625C15.8102 151.875 27.9977 154.688 35.4977 149.062C64.5602 129.375 62.6852 94.6875 89.8727 94.6875C117.06 94.6875 115.185 129.375 144.248 149.062Z", fill: "#3186FF" } },
    {
      tag: 'mask',
      attributes: { height: "125", id: "mask0_6001_409", "mask-type": "alpha", maskUnits: "userSpaceOnUse", width: "136", x: "22", y: "28" },
      children: [
        { tag: 'path', attributes: { d: "M144.248 149.062C151.748 154.688 162.998 150.938 152.685 140.625C121.748 110.625 128.31 28.125 89.8727 28.125C51.4352 28.125 57.9977 110.625 27.0602 140.625C15.8102 151.875 27.9977 154.688 35.4977 149.062C64.5602 129.375 62.6852 94.6875 89.8727 94.6875C117.06 94.6875 115.185 129.375 144.248 149.062Z", fill: "white" } },
      ],
    },
    {
      tag: 'g',
      attributes: { mask: "url(#mask0_6001_409)" },
      children: [
        {
          tag: 'g',
          attributes: { filter: "url(#filter0_f_6001_409)" },
          children: [
            { tag: 'ellipse', attributes: { cx: "36.6225", cy: "43.0872", fill: "#FFE432", rx: "36.6225", ry: "43.0872", transform: "matrix(-0.112784 0.99362 -0.99362 -0.112781 106.557 -26.4847)" } },
          ],
        },
        {
          tag: 'g',
          attributes: { filter: "url(#filter1_f_6001_409)" },
          children: [
            { tag: 'ellipse', attributes: { cx: "155.163", cy: "54.9292", fill: "#FC413D", rx: "47.4118", ry: "48.4541", transform: "rotate(76.9243 155.163 54.9292)" } },
          ],
        },
        {
          tag: 'g',
          attributes: { filter: "url(#filter2_f_6001_409)" },
          children: [
            { tag: 'ellipse', attributes: { cx: "14.6006", cy: "65.4425", fill: "#00B95C", rx: "49.5515", ry: "64.192", transform: "rotate(74.1257 14.6006 65.4425)" } },
          ],
        },
        {
          tag: 'g',
          attributes: { filter: "url(#filter3_f_6001_409)" },
          children: [
            { tag: 'ellipse', attributes: { cx: "14.6006", cy: "65.4425", fill: "#00B95C", rx: "49.5515", ry: "64.192", transform: "rotate(74.1257 14.6006 65.4425)" } },
          ],
        },
        {
          tag: 'g',
          attributes: { filter: "url(#filter4_f_6001_409)" },
          children: [
            { tag: 'ellipse', attributes: { cx: "18.1226", cy: "67.414", fill: "#00B95C", rx: "48.5679", ry: "53.4688", transform: "rotate(45.6065 18.1226 67.414)" } },
          ],
        },
        {
          tag: 'g',
          attributes: { filter: "url(#filter5_f_6001_409)" },
          children: [
            { tag: 'ellipse', attributes: { cx: "121.837", cy: "166.945", fill: "#3186FF", rx: "46.6356", ry: "44.9084", transform: "rotate(76.9243 121.837 166.945)" } },
          ],
        },
        {
          tag: 'g',
          attributes: { filter: "url(#filter6_f_6001_409)" },
          children: [
            { tag: 'ellipse', attributes: { cx: "53.9456", cy: "56.8997", fill: "#FBBC04", rx: "53.9456", ry: "56.8997", transform: "matrix(-0.409539 0.912293 -0.912294 -0.409537 162.811 -25.895)" } },
          ],
        },
        {
          tag: 'g',
          attributes: { filter: "url(#filter7_f_6001_409)" },
          children: [
            { tag: 'path', attributes: { d: "M4.21557 239.063C-25.3231 227.467 25.1577 132.061 37.7105 100.085C50.2634 68.1097 84.3853 51.5888 113.924 63.1848C143.463 74.7809 178.474 138.65 165.921 170.626C153.368 202.601 33.7543 250.659 4.21557 239.063Z", fill: "#3186FF" } },
          ],
        },
        {
          tag: 'g',
          attributes: { filter: "url(#filter8_f_6001_409)" },
          children: [
            { tag: 'path', attributes: { d: "M183.197 120.315C175.289 129.545 154.652 124.839 137.102 109.803C119.553 94.7668 111.738 75.0955 119.646 65.8656C127.554 56.6357 148.191 61.3423 165.74 76.3782C183.289 91.414 191.105 111.085 183.197 120.315Z", fill: "#749BFF" } },
          ],
        },
        {
          tag: 'g',
          attributes: { filter: "url(#filter9_f_6001_409)" },
          children: [
            { tag: 'ellipse', attributes: { cx: "148.928", cy: "36.7252", fill: "#FC413D", rx: "71.1018", ry: "44.199", transform: "rotate(34.0763 148.928 36.7252)" } },
          ],
        },
        {
          tag: 'g',
          attributes: { filter: "url(#filter10_f_6001_409)" },
          children: [
            { tag: 'ellipse', attributes: { cx: "37.848", cy: "46.0346", fill: "#FFEE48", rx: "38.1008", ry: "22.1575", transform: "rotate(112.516 37.848 46.0346)" } },
          ],
        },
      ],
    },
    {
      tag: 'defs',
      attributes: {  },
      children: [
        {
          tag: 'filter',
          attributes: { "color-interpolation-filters": "sRGB", filterUnits: "userSpaceOnUse", height: "98.4416", id: "filter0_f_6001_409", width: "111.037", x: "4.09591", y: "-44.1761" },
          children: [
            { tag: 'feGaussianBlur', attributes: { stdDeviation: "6.25234" } },
          ],
        },
        {
          tag: 'filter',
          attributes: { "color-interpolation-filters": "sRGB", filterUnits: "userSpaceOnUse", height: "215.86", id: "filter1_f_6001_409", width: "217.731", x: "46.2974", y: "-53.0009" },
          children: [
            { tag: 'feGaussianBlur', attributes: { stdDeviation: "30.2268" } },
          ],
        },
        {
          tag: 'filter',
          attributes: { "color-interpolation-filters": "sRGB", filterUnits: "userSpaceOnUse", height: "204.397", id: "filter2_f_6001_409", width: "229.238", x: "-100.018", y: "-36.7558" },
          children: [
            { tag: 'feGaussianBlur', attributes: { stdDeviation: "25.6957" } },
          ],
        },
        {
          tag: 'filter',
          attributes: { "color-interpolation-filters": "sRGB", filterUnits: "userSpaceOnUse", height: "204.397", id: "filter3_f_6001_409", width: "229.238", x: "-100.018", y: "-36.7558" },
          children: [
            { tag: 'feGaussianBlur', attributes: { stdDeviation: "25.6957" } },
          ],
        },
        {
          tag: 'filter',
          attributes: { "color-interpolation-filters": "sRGB", filterUnits: "userSpaceOnUse", height: "204.834", id: "filter4_f_6001_409", width: "205.042", x: "-84.3985", y: "-35.003" },
          children: [
            { tag: 'feGaussianBlur', attributes: { stdDeviation: "25.6957" } },
          ],
        },
        {
          tag: 'filter',
          attributes: { "color-interpolation-filters": "sRGB", filterUnits: "userSpaceOnUse", height: "190.791", id: "filter5_f_6001_409", width: "187.691", x: "27.9915", y: "71.5493" },
          children: [
            { tag: 'feGaussianBlur', attributes: { stdDeviation: "24.4184" } },
          ],
        },
        {
          tag: 'filter',
          attributes: { "color-interpolation-filters": "sRGB", filterUnits: "userSpaceOnUse", height: "197.45", id: "filter6_f_6001_409", width: "201.38", x: "-11.8808", y: "-98.7085" },
          children: [
            { tag: 'feGaussianBlur', attributes: { stdDeviation: "22.1301" } },
          ],
        },
        {
          tag: 'filter',
          attributes: { "color-interpolation-filters": "sRGB", filterUnits: "userSpaceOnUse", height: "260.404", id: "filter7_f_6001_409", width: "252.513", x: "-44.4432", y: "19.9522" },
          children: [
            { tag: 'feGaussianBlur', attributes: { stdDeviation: "19.7631" } },
          ],
        },
        {
          tag: 'filter',
          attributes: { "color-interpolation-filters": "sRGB", filterUnits: "userSpaceOnUse", height: "134.637", id: "filter8_f_6001_409", width: "140.46", x: "81.1915", y: "25.7722" },
          children: [
            { tag: 'feGaussianBlur', attributes: { stdDeviation: "17.6843" } },
          ],
        },
        {
          tag: 'filter',
          attributes: { "color-interpolation-filters": "sRGB", filterUnits: "userSpaceOnUse", height: "167.957", id: "filter9_f_6001_409", width: "187.555", x: "55.1499", y: "-47.2531" },
          children: [
            { tag: 'feGaussianBlur', attributes: { stdDeviation: "14.9365" } },
          ],
        },
        {
          tag: 'filter',
          attributes: { "color-interpolation-filters": "sRGB", filterUnits: "userSpaceOnUse", height: "146.372", id: "filter10_f_6001_409", width: "124.223", x: "-24.2633", y: "-27.1515" },
          children: [
            { tag: 'feGaussianBlur', attributes: { stdDeviation: "18.4865" } },
          ],
        },
      ],
    },
  ],
};

export const DEEPSEEK_PROVIDER_ICON: ProviderIconSvg = {
  viewBox: '0 0 24 24',
  path: 'M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z',
};

/** Atlassian Rovo four-petal spark mark. */
export const ROVO_PROVIDER_ICON: ProviderIconSvg = {
  kind: 'composite',
  viewBox: '0 0 24 24',
  children: [
    { tag: 'path', attributes: { d: 'M12 2L14.8 9.2L12 12L9.2 9.2L12 2Z', fill: '#1868DB' } },
    { tag: 'path', attributes: { d: 'M22 12L14.8 14.8L12 12L14.8 9.2L22 12Z', fill: '#8F7EE7' } },
    { tag: 'path', attributes: { d: 'M12 22L9.2 14.8L12 12L14.8 14.8L12 22Z', fill: '#F5CD47' } },
    { tag: 'path', attributes: { d: 'M2 12L9.2 9.2L12 12L9.2 14.8L2 12Z', fill: '#22A06B' } },
  ],
};

export interface CreateProviderIconSvgOptions {
  className?: string;
  dataProvider?: string;
  height?: number | string;
  parent?: HTMLElement;
  width?: number | string;
}

export function createProviderIconSvg(
  icon: ProviderIconSvg,
  options: CreateProviderIconSvgOptions = {},
): SVGElement {
  const parent = options.parent ?? activeDocument.body;
  const svg = parent.createSvg('svg');
  svg.setAttribute('viewBox', icon.viewBox);
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('claudian-provider-icon');

  if (options.width !== undefined) {
    svg.setAttribute('width', String(options.width));
  }
  if (options.height !== undefined) {
    svg.setAttribute('height', String(options.height));
  }
  if (options.className) {
    svg.classList.add(...options.className.split(/\s+/).filter(Boolean));
  }
  if (options.dataProvider) {
    svg.setAttribute('data-provider', options.dataProvider);
  }

  if (icon.kind === 'composite') {
    const idSuffix = `-${++providerIconInstance}`;
    for (const child of icon.children) {
      svg.appendChild(createProviderSvgChild(child, svg, idSuffix));
    }
    return svg;
  }

  const path = svg.createSvg('path');
  path.setAttribute('d', icon.path);
  path.setAttribute('fill', 'currentColor');
  return svg;
}

let providerIconInstance = 0;

/** Suffixes ids and `url(#id)` references so several copies of one icon never share a mask or filter. */
function createProviderSvgChild(child: ProviderSvgChild, parent: SVGElement, idSuffix: string): SVGElement {
  const element = parent.createSvg(child.tag);
  for (const [name, value] of Object.entries(child.attributes)) {
    element.setAttribute(name, name === 'id'
      ? `${value}${idSuffix}`
      : value.replace(/url\(#([^)]+)\)/g, (_match, id: string) => `url(#${id}${idSuffix})`));
  }

  for (const nestedChild of child.tag === 'path' ? [] : child.children ?? []) {
    element.appendChild(createProviderSvgChild(nestedChild, element, idSuffix));
  }

  return element;
}
