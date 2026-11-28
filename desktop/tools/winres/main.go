// Command winres writes the Windows resources (icon, manifest, version info) of an executable as
// rsrc_windows_<arch>.syso files, which `go build` links into the package in the same directory.
//
//	go run ./tools/winres -name "Warrener" -desc "Warrener Desktop" -file Warrener.exe -version 1.2.3 \
//	  -icon assets/warrener-256.png -arch amd64,arm64 -out . [-ico build/warrener.ico]
package main

import (
	"flag"
	"fmt"
	"image"
	"image/png"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/tc-hib/winres"
	"github.com/tc-hib/winres/version"
)

func main() {
	name := flag.String("name", "Warrener", "product name")
	desc := flag.String("desc", "", "file description (shown by Task Manager and the firewall)")
	file := flag.String("file", "", "original file name")
	ver := flag.String("version", "0.0.0", "version (1.2.3, 1.2.3-rc.1, 0.1.0~gitabc: the numeric prefix is used)")
	icons := flag.String("icon", "", "comma-separated PNG files (one per size, up to 256x256)")
	archs := flag.String("arch", "amd64", "comma-separated architectures (amd64, arm64)")
	out := flag.String("out", ".", "output directory")
	ico := flag.String("ico", "", "also write the icon as this .ico file (installer)")
	flag.Parse()

	rs := winres.ResourceSet{}
	if *icons != "" {
		var imgs []image.Image
		for _, p := range strings.Split(*icons, ",") {
			img, err := readPNG(p)
			if err != nil {
				log.Fatal(err)
			}
			imgs = append(imgs, img)
		}
		icon, err := winres.NewIconFromImages(imgs)
		if err != nil {
			log.Fatal(err)
		}
		if err := rs.SetIcon(winres.ID(1), icon); err != nil {
			log.Fatal(err)
		}
		if *ico != "" {
			f, err := os.Create(*ico)
			if err != nil {
				log.Fatal(err)
			}
			if err := icon.SaveICO(f); err != nil {
				log.Fatal(err)
			}
			if err := f.Close(); err != nil {
				log.Fatal(err)
			}
		}
	}
	rs.SetManifest(winres.AppManifest{
		ExecutionLevel:      winres.AsInvoker,
		DPIAwareness:        winres.DPIPerMonitorV2,
		Compatibility:       winres.Win10AndAbove,
		UseCommonControlsV6: true,
		LongPathAware:       true,
	})

	v := numericVersion(*ver)
	vi := version.Info{}
	vi.SetFileVersion(v)
	vi.SetProductVersion(v)
	for k, val := range map[string]string{
		version.ProductName:      *name,
		version.FileDescription:  *desc,
		version.OriginalFilename: *file,
		version.InternalName:     strings.TrimSuffix(*file, ".exe"),
		version.ProductVersion:   *ver,
		version.FileVersion:      *ver,
		version.CompanyName:      "Warrener",
	} {
		if val == "" {
			continue
		}
		if err := vi.Set(version.LangDefault, k, val); err != nil {
			log.Fatal(err)
		}
	}
	rs.SetVersionInfo(vi)

	for _, a := range strings.Split(*archs, ",") {
		p := filepath.Join(*out, fmt.Sprintf("rsrc_windows_%s.syso", a))
		f, err := os.Create(p)
		if err != nil {
			log.Fatal(err)
		}
		if err := rs.WriteObject(f, winres.Arch(a)); err != nil {
			log.Fatal(err)
		}
		if err := f.Close(); err != nil {
			log.Fatal(err)
		}
		fmt.Println(p)
	}
}

func readPNG(p string) (image.Image, error) {
	f, err := os.Open(p)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return png.Decode(f)
}

var numRE = regexp.MustCompile(`^\d+(\.\d+){0,3}`)

// numericVersion turns "1.2.3-rc.1" or "0.1.0~git1a2b3c" into "1.2.3.0" (Windows version resources
// are four 16-bit numbers).
func numericVersion(v string) string {
	parts := strings.Split(numRE.FindString(strings.TrimPrefix(v, "v")), ".")
	for len(parts) < 4 {
		if parts[0] == "" {
			parts[0] = "0"
		}
		parts = append(parts, "0")
	}
	return strings.Join(parts[:4], ".")
}
