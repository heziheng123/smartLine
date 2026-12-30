import { convertToExcalidrawElements } from '@excalidraw/excalidraw';
import type { Whiteboard } from './repository';

type TemplateElement = NonNullable<Parameters<typeof convertToExcalidrawElements>[0]>[number];

const card = (id: string, x: number, y: number, text: string, backgroundColor: string): TemplateElement => ({
  id, type: 'rectangle', x, y, width: 188, height: 95, strokeColor: '#53478f', backgroundColor,
  fillStyle: 'solid', label: { text, fontSize: 21 },
});

const heading = (text: string): TemplateElement => ({ type: 'text', x: 0, y: -85, text, fontSize: 34, strokeColor: '#241e40' });

const templates: { title: string; description: string; elements: TemplateElement[] }[] = [
  {
    title: '流程图', description: '用三个步骤梳理一段流程',
    elements: [heading('流程图'),
      card('start', 0, 0, '开始', '#e7e1fa'), card('step', 300, 0, '处理', '#fdf0c9'), card('end', 600, 0, '完成', '#d8efe3'),
      { type: 'arrow', x: 192, y: 48, width: 103, height: 0, start: { id: 'start' }, end: { id: 'step' } },
      { type: 'arrow', x: 492, y: 48, width: 103, height: 0, start: { id: 'step' }, end: { id: 'end' } }],
  },
  {
    title: '头脑风暴', description: '收集想法并整理下一步',
    elements: [heading('头脑风暴'), card('ideas', 0, 0, '想法', '#fdf0c9'),
      card('questions', 218, 0, '待回答的问题', '#ede4fa'), card('next', 436, 0, '下一步', '#d8efe3')],
  },
  {
    title: '页面草图', description: '快速摆出页头、侧栏和正文',
    elements: [heading('页面草图'),
      { type: 'rectangle', x: 0, y: 0, width: 640, height: 68, backgroundColor: '#e7e1fa', fillStyle: 'solid', label: { text: '页头' } },
      { type: 'rectangle', x: 0, y: 88, width: 140, height: 300, strokeColor: '#827996', label: { text: '导航' } },
      { type: 'rectangle', x: 160, y: 88, width: 480, height: 300, strokeColor: '#827996', label: { text: '正文' } }],
  },
];

export const whiteboardTemplates = templates.map(({ title, description }, index) => ({ title, description, index }));

export function templateScene(index: number): Whiteboard['scene'] {
  return { elements: convertToExcalidrawElements(templates[index].elements), appState: {}, files: {} };
}
