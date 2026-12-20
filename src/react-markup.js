import React from 'react';

const propNames = {
  acceptcharset:'acceptCharset', autocomplete:'autoComplete', autocapitalize:'autoCapitalize',
  class:'className', colspan:'colSpan', contenteditable:'contentEditable',
  crossorigin:'crossOrigin', datetime:'dateTime', fetchpriority:'fetchPriority', for:'htmlFor', formnovalidate:'formNoValidate',
  frameborder:'frameBorder', maxlength:'maxLength', minlength:'minLength', novalidate:'noValidate',
  inputmode:'inputMode', readonly:'readOnly', rowspan:'rowSpan', spellcheck:'spellCheck', tabindex:'tabIndex',
  usemap:'useMap', viewbox:'viewBox', preserveaspectratio:'preserveAspectRatio', strokewidth:'strokeWidth',
  strokelinecap:'strokeLinecap', strokelinejoin:'strokeLinejoin', fillrule:'fillRule', cliprule:'clipRule',
  xlinkhref:'xlinkHref', playsinline:'playsInline', autoplay:'autoPlay',
};

const booleanAttributes = new Set([
  'allowfullscreen','async','autofocus','autoplay','checked','controls','default','defer','disabled',
  'formnovalidate','hidden','inert','ismap','loop','multiple','muted','nomodule','novalidate','open',
  'playsinline','readonly','required','reversed','scoped','seamless','selected',
]);
const voidTags = new Set(['area','base','br','col','embed','hr','img','input','link','meta','param','source','track','wbr']);

function styleObject(style) {
  const result = {};
  for (let index = 0; index < style.length; index += 1) {
    const property = style[index];
    const name = property.startsWith('--') ? property : property.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    result[name] = style.getPropertyValue(property).trim();
  }
  return result;
}

function reactProps(element) {
  const tag = element.localName;
  const result = {};
  for (const attribute of element.attributes) {
    const originalName = attribute.name;
    const name = originalName.toLowerCase();
    if (name.startsWith('on')) continue;
    if (name === 'style') { result.style = styleObject(element.style); continue; }
    if (name === 'selected' && tag === 'option') continue;
    let value = attribute.value;
    if (booleanAttributes.has(name)) value = true;
    if (name === 'hidden' && value === 'until-found') value = 'until-found';
    const prop = propNames[name] || originalName;
    if (tag === 'input' && name === 'value') result.defaultValue = value;
    else if (tag === 'input' && name === 'checked') result.defaultChecked = true;
    else result[prop] = value;
  }
  if (tag === 'select') {
    result.defaultValue = element.multiple
      ? Array.from(element.selectedOptions, option => option.value)
      : element.value;
  }
  if (tag === 'textarea') result.defaultValue = element.value || element.textContent;
  return result;
}

function childNodesToReact(nodes, slots, parentKey) {
  return Array.from(nodes, (node, index) => nodeToReact(node, slots, `${parentKey}.${index}`)).filter(node => node !== null);
}

function nodeToReact(node, slots, key) {
  if (node.nodeType === Node.TEXT_NODE) return node.nodeValue;
  if (node.nodeType !== Node.ELEMENT_NODE) return null;
  const tag = node.localName;
  if (tag === 'script' || tag === 'noscript') return null;

  const props = reactProps(node);
  props.key = key;
  const id = node.getAttribute('id');
  const children = id && Object.hasOwn(slots, id)
    ? [htmlToReact(slots[id], slots, `${key}.slot`)]
    : tag === 'textarea'
      ? []
      : childNodesToReact(node.childNodes, slots, key);

  if (voidTags.has(tag)) return React.createElement(tag, props);
  return React.createElement(tag, props, ...children);
}

export function htmlToReact(markup, slots = {}, key = 'root') {
  if (!markup) return null;
  const template = document.createElement('template');
  template.innerHTML = String(markup);
  return React.createElement(React.Fragment, { key }, ...childNodesToReact(template.content.childNodes, slots, key));
}

