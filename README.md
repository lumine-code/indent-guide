# indent-guide

Indentation guides with active scope highlighting.

Guides are drawn as continuous vertical lines across each indentation level, including empty lines, and the guides enclosing the cursor position are highlighted.

## Features

- **Continuous guides**: vertical lines span whole indentation blocks, including empty lines.
- **Active scope highlight**: guides enclosing the cursor position are emphasized.
- **Cursor awareness**: the active guide can follow the cursor column or stick to the deepest guide on the line.
- **Fold aware**: guides collapse together with folded regions.

![Follow nested blocks with indentation guides.](.github/demo.png)

## Installation

To install `indent-guide` search for it in the Install pane of the Lumine settings, or run the command `lumine --install lumine-code/indent-guide`.

## Commands

Commands available in `lumine-workspace`:

- `indent-guide:toggle-cursor-aware-active`: switch between cursor-column and deepest-guide highlighting.

## Usage

Blank lines inherit the indentation of the next nonblank line. A blank run at the end of the file has no guides. Inline blocks leave gaps in the guides.

During scrolling, the package keeps extra rows around the viewport so the guides move with the text. In a long block it checks indentation beyond the visible rows in small batches. The active highlight can appear after the lines themselves while that check finishes.

## Customization

Set the colors of ordinary guides, enclosing guides and the active guide in your `styles.css`.

```css
lumine-text-editor {
  --indent-guide-color: rgba(158, 158, 158, 0.15);
  --indent-guide-stack-color: rgba(158, 158, 158, 0.3);
  --indent-guide-active-color: var(--accent-indicator-color);
}
```

## Contributing

Got ideas to make this package better, found a bug, or want to help add new features? Just drop your thoughts on GitHub. Any feedback is welcome!
